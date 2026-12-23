import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { config } from './config.ts'
import { hitch, diag, errInfo, redact } from './diag.ts'
import { inside } from './folder.ts'
import { videoEncode, notePace, hardwareFailedOn, type EncodeTarget, type ToneMap } from './encode.ts'

const execFileP = promisify(execFile)
export const rawUrl = (t: number, f: number) => `http://127.0.0.1:${config.port}/api/stream/${t}/${f}/raw?k=${config.internalKey}`

export interface AudioTrack { n: number; lang: string; label: string; channels?: number; default: boolean }
export interface SubTrack { n: number; lang: string; label: string; forced: boolean; default: boolean }
export interface Chapter { start: number; end: number; title: string }
export interface Probe {
  direct: boolean; videoCodec?: string; audioCodec?: string; container?: string; duration?: number; copyVideo: boolean; height?: number
  /** The source's width, so a resize can be given to the GPU as whole pixels instead of an ffmpeg expression. */
  width?: number
  hdr: boolean; audio: AudioTrack[]; subs: SubTrack[]; chapters: Chapter[]
  /** More about the picture, so the encoder settings can be sized to it instead of one guess for every file. */
  hdrKind?: 'pq' | 'hlg'; fps?: number; srcBitrate?: number; tenBit?: boolean
  /** The colour layout ffprobe reported. yuv420p is what every player takes; anything else needs a conversion. */
  pixFmt?: string
  /** The container's first timestamp, in seconds. A segment plan cut on keyframes ends at startTime + duration. */
  startTime?: number
}
/** `complete` is whether the file had fully downloaded when it was probed: a probe taken while it was arriving can be
 *  missing a stream or a height, and the decision it led to must not be kept for the life of the server because of it. */
const probes = new Map<string, { p: Probe; complete: boolean }>()

/** Drop what was learned about a file, so the next ask runs ffprobe again. */
export function forgetProbe(torrentId: number, fileIndex: number) { probes.delete(`${torrentId}:${fileIndex}`) }

/**
 * Whether the player can be handed the PICTURE and container of these bytes exactly as they are: a container it takes, a
 * picture it decodes in the colour layout every player handles. The picture's size is the player's business, not this
 * box's — a 4K television plays a 4K file, and refusing it here is what told the viewer "this would need converting" about
 * a file nothing had to be done to. `can` is the codecs the player itself said it decodes (asked in the browser, because
 * only it knows whether the screen behind it has an HEVC decoder); the box's own list covers the rest.
 *
 * Sound is NOT decided here: a container and picture a player takes says nothing about the audio track inside it, and
 * an E-AC-3 track (every AMZN WEB-DL on this box) hands the viewer a picture with no sound at all. Every caller must
 * also ask audioDirect() — see the 0.3.54 note on that function.
 */
export function directPlay(p: Probe, can?: Set<string>) {
  const codec = String(p.videoCodec ?? '')
  const containerOk = /mp4|webm/.test(p.container ?? '')
  const codecOk = DIRECT_VIDEO.has(codec) || !!can?.has(codec)
  return containerOk && codecOk && (!p.pixFmt || p.pixFmt === 'yuv420p')
}

/**
 * Whether the player decodes this file's first audio track as it is. No audio track at all is fine.
 *
 * 0.3.54: this is a fix for a regression in 0.3.48, where the /info decision began reading directPlay() alone. That
 * dropped the audio test which used to live on p.direct, so a file whose picture and container were fine was served as
 * raw bytes whatever its sound was. An MKV reports its container as "matroska,webm", so it passed the container test;
 * its audio was E-AC-3, which no browser decodes — the episode played with a picture and no sound. A file that fails
 * this goes to the MP4 repack, which carries AAC.
 */
export function audioDirect(p: Probe, can?: Set<string>) {
  const codec = String(p.audioCodec ?? '')
  return !codec || DIRECT_AUDIO.has(codec) || !!can?.has(codec)
}

const DIRECT_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1'])
const DIRECT_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis'])
/** Every episode's sound goes through this on its way to stereo AAC. A 5.1 mix folded down to two channels, and most
    streaming-era mixes anyway, sit far below where a television expects dialogue, so the volume had to be wound up to
    hear anyone and then a loud scene took the roof off. dynaudnorm lifts quiet stretches toward a steady level (at most
    about 15 dB, so room tone is not blown up), leaves what is already loud alone, and its peak target keeps it from
    clipping. It looks at about two seconds at a time, so a piece started from the middle of the file settles at once. */
export const AUDIO_LEVEL = ['-af', 'dynaudnorm=f=250:g=9:p=0.9:m=6']
/** Codecs an MP4 can hold with the picture copied. server.ts remuxes to MP4, so it uses this same set. */
export const MP4_CARRY = new Set(['h264', 'hevc', 'av1'])
/**
 * Whether the picture can be passed through untouched at ANY height: an MP4 or TS holds the codec and the player decodes
 * the colour layout. The 1080p cap belongs to the MP4 repack (a whole second file on disk), not to a stream: 0.3.55 uses
 * this so a file whose only fault is its sound is remuxed with the picture copied, at whatever resolution it is.
 */
export const copyPictureOnly = (p: Probe) => MP4_CARRY.has(String(p.videoCodec ?? '')) && (!p.pixFmt || p.pixFmt === 'yuv420p')
/** Pictures an MPEG-TS segment carries with the picture copied. AV1 and VP9 are left to the encoder. */
const TS_CARRY = new Set(['h264', 'hevc'])
/** Whether an MPEG-TS piece can carry this picture copied, for a player that decodes it. */
export const copyIntoTs = (p: Probe) => TS_CARRY.has(String(p.videoCodec ?? '')) && (!p.pixFmt || p.pixFmt === 'yuv420p')
/**
 * Whether THIS player can be handed the picture copied, inside a playlist: it decodes the codec (H.264 always; HEVC only
 * when the device said so) in the colour layout every player takes. False means the picture has to be converted.
 */
export function copyPictureFor(p: Probe, can?: Set<string>) {
  const codec = String(p.videoCodec ?? '')
  return copyIntoTs(p) && (codec === 'h264' || !!can?.has(codec))
}
/** Playing this file needs a libx264 encode: not playable as it is, not HDR (which is copied), and its picture cannot be copied. */
export const needsEncode = (p: Probe) => !p.direct && !p.hdr && !p.copyVideo

/** Subtitle formats that are text and can become WebVTT. Picture subtitles (PGS, VobSub) can't be shown in a browser. */
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'])

const LANG: Record<string, string> = { eng: 'English', spa: 'Spanish', fre: 'French', fra: 'French', ger: 'German', deu: 'German', ita: 'Italian', por: 'Portuguese', rus: 'Russian',
  jpn: 'Japanese', kor: 'Korean', chi: 'Chinese', zho: 'Chinese', dut: 'Dutch', nld: 'Dutch', swe: 'Swedish', nor: 'Norwegian', dan: 'Danish', fin: 'Finnish', pol: 'Polish',
  tur: 'Turkish', ara: 'Arabic', heb: 'Hebrew', hin: 'Hindi', cze: 'Czech', ces: 'Czech', hun: 'Hungarian', gre: 'Greek', ell: 'Greek', tha: 'Thai', und: 'Unknown' }
const langName = (code?: string) => (code ? LANG[code.toLowerCase()] ?? code : 'Unknown')
const HDR_TRC = new Set(['smpte2084', 'arib-std-b67'])

/**
 * How long ffprobe may take, before it is asked once more with three times as long.
 *
 * This was one flat 120 s and it was too short for a real film: a 6.2 GB two-hour WEB-DL read through the range endpoint
 * takes longer than two minutes to walk its chapters and packets, so the probe was killed (real report #12:
 * "ffprobe failed (signal=SIGTERM killed=true)"), and a probe with no duration is what the copy plan below then built a
 * seek out of. The budget is therefore sized from the box, not from a guess, and a kill is retried ONCE at three times
 * the length -- an escalated second try is not a retry loop, it is the same question asked with enough time to answer.
 */
const probeMs = () => Number(process.env.PROBE_TIMEOUT_MS ?? 300_000)

/** What a caller may tell the probe about the file it is asking about. */
export interface ProbeOptions {
  /** The download is whole: the answer is kept, and the file itself can be read from the disk. */
  complete?: boolean
  /** The file on the disk, built the one way it is built everywhere: join(layout.savePath, file.name). */
  source?: string
  /** The folder the torrent was saved in: `source` is only opened when it really sits inside it. */
  savePath?: string
}

/**
 * What ffprobe is handed for this file: the path on the disk when the download is whole, a URL that streams it back
 * through this server when it is not.
 *
 * A finished file is read straight off the disk. Through /raw, ffprobe walks it from byte 0 to EOF by asking this server
 * for it over HTTP, and on a completed 614 MB episode that is 614 MB read, sent and read again -- 43 seconds of it --
 * before a single frame is on screen; it happened on the first play after every restart, because what probes remember
 * lives in memory and a restart forgets it. A file still arriving has no such choice and must go through /raw: only the
 * pieces that have arrived are on the disk, and the route is what waits for the next one instead of reading a hole.
 *
 * Two things are demanded before the disk is touched, and both fail towards /raw: the caller must have said the file is
 * whole, and the path must really sit inside the folder the torrent was saved in. A path that has wandered out of it is
 * not this app's file, whatever a caller passes, so it is never opened -- and with no save folder declared there is
 * nothing to prove the path is inside, so the file is streamed like any other.
 */
export function probeSource(torrentId: number, fileIndex: number, opts: ProbeOptions = {}): string {
  const { complete, source, savePath } = opts
  if (!complete || !source || !savePath) return rawUrl(torrentId, fileIndex)
  if (inside(source, savePath) && existsSync(source)) return source
  hitch('probe', 'a finished file was offered from outside its save folder, streaming it instead', { torrentId, fileIndex })
  return rawUrl(torrentId, fileIndex)
}

/** The file's length in seconds when a probe of it has already answered (nothing is read for it), else null. */
export function knownDuration(torrentId: number, fileIndex: number): number | null {
  return probes.get(`${torrentId}:${fileIndex}`)?.p.duration ?? null
}

/** ffprobe the file -- from the disk when it is whole, through our own range endpoint when it is not -- then decide: serve raw bytes or remux/transcode to HLS. */
export async function probe(torrentId: number, fileIndex: number, opts: ProbeOptions = {}): Promise<Probe> {
  const key = `${torrentId}:${fileIndex}`
  const hit = probes.get(key)
  // A probe of a file that has finished downloading is the whole truth about it and is kept. One taken while it was still
  // arriving is used for now, but is asked again the moment the caller knows the file is complete: a partial read can
  // report no height (or no audio stream) and that answer was kept for ever before, which is what made a playable 4K file
  // announce itself as needing converting.
  if (hit && (hit.complete || !opts.complete)) return hit.p
  // One read at a time for a file: warming the next episode, opening it and the background passes can all ask at once, and
  // each used to walk the same file off the same drive.
  const asking = `${key}:${opts.complete ? 1 : 0}`
  let p = probing.get(asking)
  if (!p) { p = readProbe(torrentId, fileIndex, opts).finally(() => probing.delete(asking)); probing.set(asking, p) }
  return p
}
const probing = new Map<string, Promise<Probe>>()

async function readProbe(torrentId: number, fileIndex: number, opts: ProbeOptions): Promise<Probe> {
  const key = `${torrentId}:${fileIndex}`
  // The disk when the file is whole, /raw when it is not (see probeSource above): this is the one read that walks it.
  const input = probeSource(torrentId, fileIndex, opts)
  const ask = (ms: number) => execFileP('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', input], { timeout: ms, maxBuffer: 8 << 20 })
  const failed = (e: any, ms: number) => {
    const err: any = new Error(`ffprobe failed (code=${e.code} signal=${e.signal} killed=${e.killed} budgetMs=${ms}): ${redact(String(e.stderr || e.message)).trim().slice(0, 500)}`)
    // A file still arriving that cannot be read yet is a wait, not a fault. The read through /raw ends early when a piece it
    // needs has not come in time (an MKV's index sits at its far end, and ffprobe seeks there), and ffprobe calls that "End
    // of file". The play showed "Flix couldn't open this episode" over a bar that was still moving. Said as a 503 with
    // `arriving`, the player keeps its wait screen up and asks again, and nothing is remembered from the failed read.
    if (!opts.complete) { err.statusCode = 503; err.arriving = true; err.message = `Still arriving: ${err.message}` }
    return err
  }
  // A probe that ran out of time is asked once more with room to finish, and only then does the play see an error.
  const { stdout } = await ask(probeMs()).catch((e) => {
    const ms = probeMs() * 3
    if (!(e.killed || e.signal === 'SIGTERM')) throw failed(e, probeMs())
    hitch('probe', 'ffprobe ran out of time, asking once more with three times the budget', { torrentId, fileIndex, firstMs: probeMs(), retryMs: ms })
    return ask(ms).catch((again) => { throw failed(again, ms) })
  })
  const j = JSON.parse(stdout)
  const v = j.streams?.find((s: any) => s.codec_type === 'video')
  const a = j.streams?.find((s: any) => s.codec_type === 'audio')
  const fmt: string = j.format?.format_name ?? ''
  const pixOk = !v?.pix_fmt || v.pix_fmt === 'yuv420p'
  const height: number | undefined = v?.height
  // What a repack into MP4 can carry with the picture copied. The height cap belongs to that copy (a second full file on
  // the disk), not to direct play: handing the bytes over as they are costs this box nothing at any resolution.
  const vOk = !!v && DIRECT_VIDEO.has(v.codec_name) && pixOk && (height ?? 0) <= 1080
  const audio: AudioTrack[] = (j.streams ?? []).filter((s: any) => s.codec_type === 'audio').map((s: any, n: number) => ({
    n, lang: s.tags?.language ?? 'und', channels: s.channels, default: !!s.disposition?.default,
    label: [langName(s.tags?.language), s.tags?.title && !/^(stereo|surround|\d\.\d)/i.test(s.tags.title) ? s.tags.title : '', s.channels > 2 ? `${s.channels - 1}.1` : ''].filter(Boolean).join(' · '),
  }))
  const subs: SubTrack[] = (j.streams ?? []).filter((s: any) => s.codec_type === 'subtitle').map((s: any, n: number) => ({ s, n }))
    .filter(({ s }: any) => TEXT_SUBS.has(s.codec_name))
    .map(({ s, n }: any) => ({ n, lang: s.tags?.language ?? 'und', forced: !!s.disposition?.forced, default: !!s.disposition?.default,
      label: [langName(s.tags?.language), s.tags?.title && !/^(full|default)$/i.test(s.tags.title) ? s.tags.title : '', s.disposition?.forced ? 'Forced' : '', s.disposition?.hearing_impaired ? 'CC' : ''].filter(Boolean).join(' · ') }))
  const fpsRaw = String(v?.avg_frame_rate ?? v?.r_frame_rate ?? '')
  const [fn, fd] = fpsRaw.split('/').map(Number)
  const fps = fn > 0 && fd > 0 ? Math.min(120, fn / fd) : undefined
  const chapters: Chapter[] = (j.chapters ?? []).map((c: any) => ({ start: Number(c.start_time), end: Number(c.end_time), title: String(c.tags?.title ?? '') })).filter((c: Chapter) => c.end > c.start)
  const p: Probe = {
    direct: false, videoCodec: v?.codec_name, audioCodec: a?.codec_name, container: fmt,
    duration: j.format?.duration ? Number(j.format.duration) : undefined, copyVideo: vOk, height, width: v?.width ? Number(v.width) : undefined,
    hdr: HDR_TRC.has(v?.color_transfer ?? ''), audio, subs, chapters,
    hdrKind: v?.color_transfer === 'arib-std-b67' ? 'hlg' : v?.color_transfer === 'smpte2084' ? 'pq' : undefined,
    fps, srcBitrate: v?.bit_rate ? Number(v.bit_rate) : undefined,
    tenBit: /p0?1[0246](le|be)?$/.test(String(v?.pix_fmt ?? '')), // yuv420p10le, p010le; not yuv410p or yuv411p
    pixFmt: v?.pix_fmt,
    startTime: Number.isFinite(Number(j.format?.start_time)) ? Number(j.format.start_time) : undefined,
  }
  // The answer for a player that has said nothing about itself: the box's own list of what every player takes.
  p.direct = directPlay(p) && audioDirect(p)
  // No picture at all means the read did not reach the streams: nothing worth remembering, so the next ask runs again.
  if (v) probes.set(key, { p, complete: !!opts.complete })
  return p
}

/** One ffmpeg started at segment `from`; `stopAt` is the first segment that was already on disk then (it ends there on its own). */
interface Run {
  proc: ChildProcess; from: number; stopAt: number; exited: boolean
  /** How ffmpeg ended, and the last of what it said: a run stopped on purpose (a signal) is no failure (B94). */
  code?: number | null; signal?: NodeJS.Signals | null; said: string
  /** Started below the play on screen (niced, one decode thread): a job that is raised restarts it (B38, B42). */
  low: boolean
  /** The furthest piece a player has asked this run for, and when it last did: a run far ahead of what is asked is paused
      (I16), and one a waiting request depends on is never killed to start another (B8). */
  askedTo: number; usedAt: number
  /** Where the look for this run's finished pieces has got, so a poll reads what is new and no more (I52). */
  scan: number
}
/**
 * A copy that is served as a complete playlist from the first request, with ffmpeg started wherever the viewer actually is.
 * `bounds` holds where each piece starts, plus the end: SEG apart for a converted picture (its keyframes are forced
 * there), and on the file's own keyframes for a copied one, because a copied picture can only be cut on a keyframe.
 */
interface Vod {
  count: number; bounds: number[]; copy?: boolean; start: (from: number, stopAt: number) => string[]
  /** The ffmpeg runs of this job. Usually one; two screens at different places in the same file get one each (B8). */
  runs: Run[]
  done: Set<number>
  /** The pieces requests are waiting for right now, one entry per request. */
  waiting: Map<symbol, number>
  /** How much of each segment list (a copied run's CSV) has been read already (I52). */
  read: Map<string, number>
  /** Rebuild the encoder flags on the CPU after a hardware encode failed on this file, once. */
  rebuild?: (why: string) => Promise<void>
  retried?: boolean
  /** How long a run that finished on its own took for how much video: a converted cut of a whole file only (B45). */
  pace?: (tookMs: number, videoMs: number) => void
}
interface Job {
  proc: ChildProcess | null; dir: string; idle: NodeJS.Timeout; torrentId: number; ready: Promise<void>; vod?: Vod; touched: number; low?: boolean
  /** The key this job is filed under, so a timer can check it is still this job's before it stops anything (B39). */
  key: string
  /** Made ahead of the play (prebuild): one decode thread and the idle disk class, until a play joins it (B38). */
  background?: boolean
  /** Below the play on screen only because the box was over its job cap when it started: lifted once it is not (B42). */
  capLow?: boolean
  /** A play has joined a job a prebuild is still setting up: its keyframe wait is cut to the play's 20 s from here (B38). */
  joined?: () => void
  /** stopJob was called on purpose: an ffmpeg that ends now is not a failure (B40). */
  stopping?: boolean
  /** Which file, and which rendition of it, this job is: what keepHls needs to mark the folder kept once the job stops. */
  fileIndex: number; audio: number; hdr: boolean; encode: boolean; maxH: number
  /** This job holds one of the box's encode slots. A copied picture does not: see planCap. */
  enc?: boolean
  /** The last time this job kept the player waiting, and how long for: what the player reads before it blames the line. */
  late?: number; lateAt?: number
  /** A player has asked this job for a piece: it is being watched, not merely prepared. */
  played?: boolean
  /** The opening minutes were cut ahead of the play (buildHead), and how many times ffmpeg was started for that. */
  head?: boolean; headTries?: number
  /** When a player last opened this file on this job (/info), and the first piece it asked for after that: see warming(). */
  openedAt?: number; firstAsk?: number
  /** How long the pieces are kept after the job stops, instead of being deleted with it (the player left: see releaseHls). */
  keepMs?: number
  /** A forward-only remux: the furthest of its pieces a player has asked for (I16). */
  readSeg?: number
  /** A forward-only remux held with SIGSTOP because it is far ahead of what the player has read (I16). */
  paused?: boolean
}
const jobs = new Map<string, Job>()
const hlsRoot = () => join(config.dataDir, 'hls')

/**
 * Stop this job after `ms`, unless its key belongs to another job by then. A timer armed for a job that had since been
 * replaced fired about twelve hours later, killed the conversion holding the key at that moment and deleted its folder
 * under the player (B39): every idle timer goes through here, so a timer only ever stops the job it was armed for.
 */
function armIdle(j: Job, ms: number) {
  clearTimeout(j.idle)
  j.idle = setTimeout(() => { if (jobs.get(j.key) === j) stopJob(j.key) }, ms).unref()
}
/** The runs of a job still going. */
const liveRuns = (v: Vod) => v.runs.filter((r) => !r.exited && r.proc.exitCode === null && r.proc.signalCode === null)

/**
 * ffmpeg at a lower priority than everything else, for the copies made ahead of time (prebuild.ts). A copy built while
 * nobody is watching must never be the reason a play, a download or the app itself stutters: the decoder is limited with
 * -threads 1 before -i (see ensureHls), and the whole process is niced if this box has nice.
 */
const NICE = existsSync('/bin/nice') || existsSync('/usr/bin/nice')
/** The idle disk class as well, where the box has ionice: a copy cut while an episode plays reads the drive the player reads. */
const IONICE = ['/usr/bin/ionice', '/bin/ionice'].find((p) => existsSync(p))
const spawnRaw = (args: string[], low?: boolean) => (low && NICE
  ? (IONICE
    ? spawn(IONICE, ['-c3', 'nice', '-n', '19', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    : spawn('nice', ['-n', '19', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] }))
  : spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] }))
/**
 * ffmpeg, with what it says kept. Its stderr used to go straight to the container's console, so a conversion that died
 * left "ffmpeg failed" in Flix's log and the reason nowhere anyone looks. The text still goes to the console as before; the
 * last of it is kept, and an exit with an error is written to the log with the input, the encoder and that tail. A run
 * this file stopped on purpose (SIGKILL when the viewer moved on) is not an error and is not written.
 */
const spawnFf = (args: string[], low?: boolean) => {
  const proc = spawnRaw(args, low)
  const started = Date.now()
  let tail = '', part = ''
  // Passed on a line at a time, redacted: ffmpeg names its input, and the input is the /raw address with the internal key in
  // it. Whole lines (ffmpeg ends its progress lines with \r), so the key is never split across two writes and missed.
  const pass = (text: string) => { if (text) process.stderr.write(redact(text)) }
  proc.stderr?.on('data', (d: Buffer) => {
    const s = part + String(d), cut = Math.max(s.lastIndexOf('\n'), s.lastIndexOf('\r')) + 1
    pass(s.slice(0, cut)); part = s.slice(cut)
    if (part.length > 4096) { pass(part); part = '' }
    tail = (tail + String(d)).slice(-1500)
  })
  proc.stderr?.on('end', () => { pass(part); part = '' })
  proc.on('error', (e) => diag('ffmpeg', 'ffmpeg could not start', { ...errInfo(e), low: !!low }, 'error'))
  proc.on('exit', (code, signal) => {
    if (signal || code === 0 || code === null) return
    const after = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null }
    const input = after('-i')
    diag('ffmpeg', 'ffmpeg exited with an error', {
      code, ms: Date.now() - started, low: !!low, input: input ? redact(input.split('/').slice(-2).join('/')).slice(0, 160) : null,
      video: after('-c:v'), audio: after('-c:a'), seek: after('-ss'), hw: args.includes('-hwaccel') ? after('-hwaccel') : null,
      said: redact(tail.trim().split('\n').slice(-8).join(' | ')).slice(0, 900),
    }, 'error')
  })
  return proc
}

/**
 * One job (and folder) per file and chosen audio track, so switching language doesn't disturb anyone else watching.
 * `encode` is the converted cut of a picture that is otherwise copied: a player that cannot decode HEVC gets that one,
 * while a player that can keeps the copy, and the two never share pieces. `maxH` is a smaller cut asked for by a viewer
 * on a slow connection (720 or 480); each size is a job of its own, so a phone on 480p never disturbs the TV.
 */
export function jobDir(torrentId: number, fileIndex: number, audio = 0, hdr = false, encode = false, maxH = 0) {
  return join(hlsRoot(), `${torrentId}-${fileIndex}${audio ? `-a${audio}` : ''}${hdr ? '-hdr' : ''}${encode ? '-x' : ''}${maxH ? `-h${maxH}` : ''}`)
}
const jobKey = (t: number, f: number, a = 0, hdr = false, encode = false, maxH = 0) => `${t}:${f}:${a}${hdr ? ':hdr' : ''}${encode ? ':x' : ''}${maxH ? `:h${maxH}` : ''}`

/** The sizes a viewer can ask for, as the box each fits inside: "720p" is 1280x720 whatever the shape of the picture. */
export const QUALITIES: Record<number, [number, number]> = { 720: [1280, 720], 480: [854, 480] }
export const qualityOf = (v: unknown) => { const n = Number(v); return n in QUALITIES ? n : 0 }

/**
 * The resize as whole pixels, for the GPU to do instead of the CPU. This is the same geometry as the `scale` expression
 * in ensureHls (fit inside the box, never enlarge, even sides), and null when it cannot be worked out exactly -- a probe
 * with no width leaves the CPU to scale rather than guessing a width that changes the aspect ratio.
 */
export function scaleTarget(w: number | undefined, h: number | undefined, box: [number, number] | null, outH: number): EncodeTarget | null {
  if (!w || !h || w < 2 || h < 2) return null
  let tw: number, th: number
  if (box) {
    const fitW = Math.min(w, box[0])
    const fitH = Math.round(fitW * h / w)
    if (fitH <= box[1]) { tw = fitW; th = fitH } else { th = Math.min(h, box[1]); tw = Math.round(th * w / h) }
  } else if (h > outH) {
    th = outH
    tw = Math.round(w * outH / h)
  } else return null
  tw -= tw % 2; th -= th % 2
  if (tw < 2 || th < 2 || (tw === w && th === h)) return null
  return { w: tw, h: th }
}

/** A job touched this recently is being watched right now, and is never closed to make room for another. */
const ACTIVE_MS = 90_000
/** How long a rendition this playback has left keeps its slot before the one replacing it takes it. */
const SUPERSEDE_MS = 5_000

/**
 * A play is a claim on the box, and everything else in here is background work.
 *
 * On a small box that is the whole difference between an episode that plays and one that keeps stopping. Measured
 * 2026-11-12: four cores at load 9 with two gigabytes swapped, so a piece the player asked for cost 2.5 s to make
 * instead of the 133 ms it costs on an idle box; meanwhile an ffmpeg for a different episode was still running and wrote
 * 3,914,000,000 bytes while the episode on screen stalled at bufferedAhead 0 and the player's clock drifted back 17 s.
 * The prebuild had correctly decided 82 times in three hours not to start anything new -- but nothing stopped what was
 * already running, and nothing told the prebuild that a play had begun after it started.
 *
 * So: `beginPlayback` records which file is on screen, stops the background work that is running for anything else (what
 * was already cut stays on disk), and from then on `backgroundRunAllowed` refuses to start more until the player has been
 * quiet for PLAY_HOLD_MS. Every request the player makes pushes that clock on (see touchHls), so the hold lasts exactly
 * as long as somebody is watching and lapses by itself when nobody is.
 */
const PLAY_HOLD_MS = 120_000
let playedAt = 0
/** Files that have been on screen lately, so the cache guard cannot take one away: `${torrentId}-${fileIndex}`. */
const watched = new Map<string, number>()
/** How many of those folders the guard protects at once: what is on screen, and the two before it. */
const WATCH_KEEP = 3

/** A player asked for this file: the box is in use, and its folder is not the cache guard's to remove. */
export function notePlaying(torrentId: number, fileIndex?: number) {
  playedAt = Date.now()
  if (fileIndex === undefined) return
  watched.set(`${torrentId}-${fileIndex}`, playedAt)
  if (watched.size > 500) watched.delete(watched.keys().next().value!)
}

/** Whether somebody is watching right now: a play, and a request from the player within the last two minutes. */
export const playingNow = (now = Date.now()) => playedAt > 0 && now - playedAt < PLAY_HOLD_MS

/** The cache folders of what was on screen lately, most recent first and at most WATCH_KEEP of them. */
export function protectedDirs(now = Date.now()): string[] {
  const window = Math.max(1, config.hls.keepHours) * 3600_000
  return [...watched.entries()].filter(([, at]) => now - at < window).sort((a, b) => b[1] - a[1]).slice(0, WATCH_KEEP).map(([k]) => k)
}

/** The `${torrentId}-${fileIndex}` a cache folder belongs to, whatever rendition of it the folder holds. */
const dirKey = (dir: string) => { const m = /^(\d+)-(\d+)/.exec(dir); return m ? `${m[1]}-${m[2]}` : null }

/**
 * Whether a run may start. Background work -- a copy cut ahead, the whole-file remux a fallback started -- does not start
 * while somebody is watching, unless it is the opening of the NEXT episode: that one is bounded (see buildHead), and it is
 * what makes the next play start at once. The file on screen is never refused.
 */
export function backgroundRunAllowed(j: { low?: boolean; played?: boolean; head?: boolean }, now = Date.now()): boolean {
  if (j.played) return true // the episode on screen: it is what the viewer is waiting for
  if (j.head) return true // at most three minutes of one file, and gated on memory and stalls by the caller
  if (!j.low) return true // a foreground job: something a play is being served from
  return !playingNow(now)
}

/**
 * A play started on `torrentId`: stop the background work running for anything else, and keep what is on screen. The
 * pieces already cut stay where they are, so the next play of that file picks up from them instead of from zero.
 */
export function beginPlayback(torrentId: number, fileIndex?: number): number {
  notePlaying(torrentId, fileIndex)
  const now = Date.now()
  const stopped: string[] = []
  // The file on screen is kept, not the whole torrent: a season pack is one torrent, and the head cut of ANOTHER episode of it
  // is background work like any other (B100).
  const mine = fileIndex === undefined ? `${torrentId}:` : `${torrentId}:${fileIndex}:`
  for (const [key, j] of [...jobs]) {
    if (key.startsWith(mine)) continue
    // A second screen is not background: a job a player is reading (played, or touched within ACTIVE_MS) is left alone, so
    // one person pressing play never stops the episode somebody else is watching. Work made in the background (a head cut)
    // is touched only when it is made, which is no sign of a player: it stands down whenever it was started.
    if (j.played || (!j.background && now - j.touched < ACTIVE_MS)) continue
    const runs = j.vod ? liveRuns(j.vod) : []
    const live = runs.length > 0 || (!!j.proc && j.proc.exitCode === null)
    if (!live) continue
    for (const r of runs) r.proc.kill('SIGKILL')
    if (j.proc) j.proc.kill('SIGKILL')
    j.head = false
    stopped.push(key)
  }
  if (stopped.length) hitch('hls', 'stopped the copy running in the background: a play started', { passed: stopped.join(','), torrent: torrentId, file: fileIndex ?? null })
  return stopped.length
}

/** A job as the cap sees it: when it was last read, and whether it holds one of the box's encode slots. */
export interface CapView { key: string; touched: number; enc: boolean }
/** What starting one more job means for the ones already running. */
export interface CapPlan { close: string[]; low: boolean; encoders: number; cap: number }
const playbackOf = (key: string) => key.split(':').slice(0, 2).join(':')

/**
 * Whether one more job fits, and what has to go so that it does. Pure, so the accounting can be tested without ffmpeg.
 *
 * Three things were wrong with the loop this replaces (measured on the box 2026-11-04 at 00:16:24Z: cap 1, running 3,
 * one playback, load 11.9-13.7, every segment 1-3.5 s late):
 * - it counted `jobs.size`, which INCLUDES the job being started, so with cap 1 every single start was already "over the
 *   cap" and the alarm fired fifteen times before anything had gone wrong;
 * - it counted jobs rather than encodes, so a copied picture's remux -- a fraction of a core, and the fallback a viewer
 *   steps back up to -- held the slot an encoder needed;
 * - and when every job was live it only LOGGED and returned, so cap 1 ran three ffmpeg. Nothing enforced it.
 *
 * Only an encode holds a slot now. Room is made by closing a job nobody is watching (untouched for ACTIVE_MS: a live job
 * is still never closed to make room for another screen), and then by closing the rendition THIS playback has left for
 * the one being started: a player watches one size at a time, so after SUPERSEDE_MS that one is abandoned whatever the
 * ninety-second grace would say. That is what stops one play running three encoders.
 *
 * If a slot is still not free, the new job is not refused -- a second screen is never turned away -- but it starts `low`:
 * niced, so the stream someone is already watching keeps the cores.
 */
export function planCap(view: CapView[], cap: number, starting: string, startingEnc: boolean, now: number): CapPlan {
  const max = Math.max(1, cap)
  const holding = view.filter((v) => v.enc && v.key !== starting).sort((a, b) => a.touched - b.touched)
  const close: string[] = []
  let encoders = holding.length
  if (startingEnc) {
    const room = () => encoders + 1 <= max
    for (const v of holding) {
      if (room()) break
      if (now - v.touched < ACTIVE_MS) continue
      close.push(v.key); encoders--
    }
    for (const v of holding) {
      if (room()) break
      if (close.includes(v.key)) continue
      if (playbackOf(v.key) !== playbackOf(starting)) continue
      if (now - v.touched < SUPERSEDE_MS) continue
      close.push(v.key); encoders--
    }
  }
  return { close, low: startingEnc && encoders + 1 > max, encoders: encoders + (startingEnc ? 1 : 0), cap: max }
}

/** Apply planCap to the jobs running now, and say whether the new one has to run below them. */
function enforceJobCap(startKey: string, startingEnc: boolean): boolean {
  const now = Date.now()
  const plan = planCap([...jobs].map(([key, j]) => ({ key, touched: j.touched, enc: !!j.enc })), config.transcode.maxJobs, startKey, startingEnc, now)
  for (const key of plan.close) {
    const idleSec = Math.round((now - (jobs.get(key)?.touched ?? now)) / 1000)
    hitch('encode', playbackOf(key) === playbackOf(startKey)
      ? 'closed the rendition this play left, so one play holds one conversion'
      : 'closed an idle conversion to stay within the job cap', { cap: plan.cap, closed: key, idleSec })
    stopJob(key)
  }
  if (plan.low) hitch('encode', 'a second play is over the job cap: this conversion runs below the one already playing', { cap: plan.cap, encoders: plan.encoders })
  return plan.low
}

/** Stop a job. `drop` deletes its pieces even where the job would keep them for a re-watch (the cache guard, a torrent gone). */
function stopJob(key: string, drop = false) {
  const j = jobs.get(key)
  if (!j) return
  clearTimeout(j.idle)
  j.stopping = true
  // Out of the map BEFORE keepHls is asked below. keepHls looks the job up by its key: while the dying job was still filed
  // there it armed a new twelve-hour timer on it, and that timer later stopped whatever job held the key by then (B39).
  jobs.delete(key)
  j.proc?.kill('SIGKILL')
  if (j.vod) for (const r of j.vod.runs) if (!r.exited) r.proc.kill('SIGKILL')
  // The pieces already cut stay on disk for a while (see releaseHls): deleting them here made every re-watch a rebuild
  // from zero, and the cache guard trims them by age and size like any other folder once they are no longer needed.
  if (j.keepMs && !drop) {
    keepHls(j.torrentId, j.fileIndex, j.keepMs, j.audio, j.hdr, j.encode, j.maxH)
    return
  }
  rmSync(j.dir, { recursive: true, force: true })
}

/** The torrent and file a cache file belongs to (`12-3`, `12-3-a1-x`, `12-3.json`, `12-3-0.vtt`), or null. */
const fileOf = (name: string) => { const m = /^(\d+)-(\d+)(?:[-.]|$)/.exec(name); return m ? { t: Number(m[1]), f: Number(m[2]) } : null }

/**
 * Everything kept for a torrent's files: their conversions and folders, keyframe lists, subtitles read out of them and what
 * their probes said. `files` names the files that are going, when it is not the whole torrent: trimming a pack's watched
 * episodes used to stop and delete the conversion of every episode in it, including the one on screen (B43).
 */
export function stopJobsFor(torrentId: number, files?: number[]) {
  const ours = (t: number, f: number) => t === torrentId && (!files || files.includes(f))
  for (const [k, j] of [...jobs]) if (ours(j.torrentId, j.fileIndex)) stopJob(k, true)
  forgetKeyframes(torrentId, files)
  for (const k of [...vttCache.keys()]) { const [t, f] = k.split(':').map(Number); if (ours(t, f)) vttCache.delete(k) }
  for (const [k, fl] of [...followers]) { const [t, f] = k.split(':').map(Number); if (ours(t, f)) { fl.stop(); followers.delete(k) } }
  // What the probes said and the subtitles read out are of no use once the file is gone, and nothing else removes them (I55).
  for (const k of [...probes.keys()]) { const [t, f] = k.split(':').map(Number); if (ours(t, f)) probes.delete(k) }
  for (const [root, dirs] of [[hlsRoot(), true], [subsCacheDir(), false]] as const) {
    if (!existsSync(root)) continue
    for (const d of readdirSync(root)) { const o = fileOf(d); if (o && ours(o.t, o.f)) rmSync(join(root, d), { recursive: dirs, force: true }) }
  }
}
export function cleanHlsCache() { rmSync(hlsRoot(), { recursive: true, force: true }) }

/** Every byte the copy cache is holding, per folder. */
export function hlsCacheBytes(): { dir: string; bytes: number }[] {
  if (!existsSync(hlsRoot())) return []
  const out: { dir: string; bytes: number }[] = []
  for (const d of readdirSync(hlsRoot())) {
    let bytes = 0
    try { for (const f of readdirSync(join(hlsRoot(), d))) bytes += statSync(join(hlsRoot(), d, f)).size } catch { /* being written right now */ }
    out.push({ dir: d, bytes })
  }
  return out
}

/**
 * Make room. The oldest folders nobody is watching go until the cache is back under `maxBytes`: a copy is well over 700 MB
 * for a 1080p episode, so a few of them would fill the box. A folder in use -- the job the player is reading, or one a
 * caller named in `keep` -- is never evicted, whatever the cap says: the guard must not take away what is on screen.
 */
export function evictHls(maxBytes: number, keep: string[] = []): { removed: string[]; freed: number; left: number } {
  const now = Date.now()
  const all = hlsCacheBytes()
  let left = all.reduce((n, x) => n + x.bytes, 0)
  const candidates = all.map((x) => {
    const key = [...jobs.keys()].find((k) => jobs.get(k)!.dir === join(hlsRoot(), x.dir))
    const j = key ? jobs.get(key) : undefined
    // A folder with no job is left over from an earlier run: its own last write is the best idea of when it was made.
    let touched = j?.touched ?? 0
    if (!j) { try { touched = statSync(join(hlsRoot(), x.dir)).mtimeMs } catch { /* gone */ } }
    return { ...x, key, touched, active: !!j && now - j.touched < ACTIVE_MS }
  })
  // What somebody watched lately is never taken, whatever the cap says: the guard must not take away the episode that is
  // on screen, or the one the player went back to a minute ago (2026-11-12: the folder of the file being watched was
  // emptied and the whole 589-piece build restarted under the player).
  const pinned = protectedDirs(now)
  const removable = candidates
    .filter((x) => !x.active && !keep.includes(x.dir) && !pinned.includes(dirKey(x.dir) ?? ''))
    .sort((a, b) => a.touched - b.touched)
  const removed: string[] = []
  let freed = 0
  for (const x of removable) {
    if (left <= maxBytes) break
    // Removed, not handed to the keep: a job stopped with keepMs keeps its folder, and the guard was counting that folder
    // as freed while every byte of it was still on the disk (B39).
    if (x.key) stopJob(x.key, true)
    rmSync(join(hlsRoot(), x.dir), { recursive: true, force: true })
    left -= x.bytes; freed += x.bytes; removed.push(x.dir)
  }
  return { removed, freed, left }
}

/** Whether anything is being watched right now: a job touched within the last minute and a half has a player on it. */
export function hlsBusy(): boolean {
  const now = Date.now()
  return [...jobs.values()].some((j) => now - j.touched < ACTIVE_MS)
}

/** A copy made ahead of time is kept until the disk guard wants the room, not closed for idleness after ten minutes. */
export function keepHls(torrentId: number, fileIndex: number, ms: number, audio = 0, hdr = false, encode = false, maxH = 0) {
  const key = jobKey(torrentId, fileIndex, audio, hdr, encode, maxH)
  const j = jobs.get(key)
  if (!j) {
    // Nothing is running for it any more (the player left and the job stopped): say how long the pieces that were cut are
    // worth keeping, so the guard counts them as recently watched instead of as the oldest thing on the disk.
    if (existsSync(jobDir(torrentId, fileIndex, audio, hdr, encode, maxH))) watched.set(`${torrentId}-${fileIndex}`, Date.now())
    return false
  }
  j.keepMs = ms
  armIdle(j, ms)
  return true
}

let zscale: boolean | null = null
/** HDR to SDR needs ffmpeg's zscale filter; checked once. Without it HDR is passed through (and looks washed out). */
export async function canToneMap(): Promise<boolean> {
  if (zscale === null) zscale = await execFileP('ffmpeg', ['-hide_banner', '-filters']).then((r) => /\bzscale\b/.test(r.stdout) && /\btonemap\b/.test(r.stdout)).catch(() => false)
  return zscale
}
/**
 * HDR (PQ or HLG) to SDR. mobius keeps highlights from flattening the way hable does -- sky and lamps stay bright
 * instead of going grey -- with desat=2 so the very brightest parts lose saturation rather than turning neon.
 */
export const TONEMAP = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=mobius:desat=2,zscale=t=bt709:m=bt709:r=tv,format=yuv420p'

/**
 * The encoder flags live in encode.ts now, which uses the GPU's encoder when the container can see one and
 * otherwise x264 at the profile saved in settings (economy by default: measured to keep up with two jobs at once).
 */

/** Length of one piece of the converted video. Short, so a seek only has to fetch a small piece before it plays. */
export const SEG = 4

/**
 * Whether this file can go to the player as HDR rather than being tonemapped down to SDR. The client says it can
 * show HDR; HEVC 10-bit is copied untouched (PQ or HLG tags kept), because re-encoding 10-bit would cost CPU for a
 * worse picture. Anything else, or a file above 1080p, still gets the SDR path.
 */
export function hdrCopyOk(p: Probe, clientSaysHdr: boolean) {
  return !!clientSaysHdr && p.hdr && p.tenBit !== false && p.videoCodec === 'hevc' && (p.height ?? 0) <= 1080
}

const AHEAD = 2 // a request this many segments past where ffmpeg is working waits for it; further away, ffmpeg is started there instead
/**
 * How far a run may get past the furthest piece a player has asked it for before it is paused (I16): about two minutes of
 * pieces, more than the player's own 90 s buffer asks ahead. A conversion used to run on to the end of the episode whatever
 * the viewer did -- a whole core, or the GPU, for an episode watched for five minutes. A paused run is started again by the
 * next piece asked for that is not there, exactly as a seek is.
 */
const LEAD = 30
/** A run a player read this recently is somebody's, and is not killed to start a run for somebody else (B8). */
const RUN_HOLD_MS = 10_000
/** At most this many ffmpeg runs for one job: two screens on the same file at different places get one each (B8). */
const MAX_RUNS = 2
const segPath = (j: Job, n: number) => join(j.dir, `seg${String(n).padStart(5, '0')}.ts`)
/**
 * The same for the forward-only remux of a file still downloading (I16), whose pieces are 6 s: it is held (SIGSTOP) once it
 * has finished this many pieces past the furthest one a player has asked for -- two minutes, past the player's own buffer --
 * and let go (SIGCONT) once the player has come within REMUX_RESUME of its edge. It cannot be stopped and started again
 * like a planned run (it has no plan to start from, and a fresh remux begins at byte 0 and wipes the folder), so it is
 * frozen in place: it keeps its input connection and carries on from the very packet it stopped at. Before this it ran to
 * the end of the episode whatever the viewer did, and a remux nobody was reading at all ran on for ten minutes.
 */
export const REMUX_LEAD = 20
export const REMUX_RESUME = 10

/**
 * Everything already in the folder, read in full: when a run is started and when one ends. A converted segment is written
 * under a temporary name and renamed when whole, so a name that exists can be served. A copied one comes from ffmpeg's
 * segment muxer, which has no temporary names: it is whole once its run's list names it.
 */
function scanDone(j: Job) {
  const v = j.vod!
  for (const f of readdirSync(j.dir)) {
    const m = /^seg(\d{5})\.ts$/.exec(f)
    if (m && !v.copy) v.done.add(Number(m[1]))
    if (v.copy && /^list\d+\.csv$/.test(f)) readList(j, f)
  }
}

/** The lines a copied run's segment list has gained since the last look, and only those (I52). */
function readList(j: Job, name: string) {
  const v = j.vod!
  const path = join(j.dir, name)
  let size: number
  try { size = statSync(path).size } catch { return }
  let at = v.read.get(name) ?? 0
  if (size < at) at = 0 // written again from the start by a later run
  if (size === at) return
  const buf = Buffer.alloc(size - at)
  const fd = openSync(path, 'r')
  try { readSync(fd, buf, 0, buf.length, at) } finally { closeSync(fd) }
  const text = buf.toString('latin1')
  const end = text.lastIndexOf('\n')
  if (end < 0) return // half a line: read it when it is whole
  for (const line of text.slice(0, end).split('\n')) { const s = /^seg(\d{5})\.ts,/.exec(line); if (s) v.done.add(Number(s[1])) }
  v.read.set(name, at + end + 1)
}

/**
 * What the runs going now have finished since the last look. A waiting request asks this every 60 ms, and it used to list
 * the folder and read every segment list each time: about sixteen directory listings a second per waiting request (I52).
 * Now it is one small read of a list that grew, or one stat of the piece a converting run is on.
 */
function refresh(j: Job) {
  const v = j.vod!
  for (const r of v.runs) {
    if (v.copy) readList(j, `list${r.from}.csv`)
    else while (r.scan < Math.min(r.stopAt, v.count) && (v.done.has(r.scan) || existsSync(segPath(j, r.scan)))) v.done.add(r.scan++)
  }
}

function vodNext(v: Vod, r: Run) { let n = r.from; while (v.done.has(n)) n++; return n }
const isLive = (r: Run) => !r.exited && r.proc.exitCode === null && r.proc.signalCode === null
/** Whether this run will make piece `n` soon enough that a request for it should wait for the run rather than start another. */
const covers = (v: Vod, r: Run, n: number) => isLive(r) && n >= r.from && n < r.stopAt && n <= vodNext(v, r) + AHEAD

/** Start one ffmpeg for pieces [n, stopAt). Every run of a job goes through here. */
function launch(j: Job, n: number, stopAt: number, askedTo: number): Run {
  const v = j.vod!
  const end = stopAt >= v.count ? Infinity : stopAt
  if (v.copy) v.read.delete(`list${n}.csv`) // the run writes its list from the start
  const low = !!j.low
  const started = Date.now()
  const proc = spawnFf(v.start(n, end), low)
  const run: Run = { proc, from: n, stopAt: end, exited: false, said: '', low, askedTo, usedAt: Date.now(), scan: n }
  proc.stderr?.on('data', (d: Buffer) => { run.said = (run.said + String(d)).slice(-1500) })
  proc.on('error', () => { run.exited = true; v.runs = v.runs.filter((r) => r !== run) })
  proc.on('exit', (code, signal) => {
    run.exited = true; run.code = code; run.signal = signal
    v.runs = v.runs.filter((r) => r !== run)
    try { scanDone(j) } catch { /* folder already removed */ }
    // Real timings, so a profile that cannot keep up shows up in the log instead of being felt as a hitch. Only a run that
    // went the way a play's runs go counts (B45): finished on its own, at full priority, from a whole file. A run that was
    // stopped, niced, or waited on a download says nothing about how fast the encoder is.
    if (code === 0 && !signal && !low) v.pace?.(Date.now() - started, (v.bounds[Math.min(stopAt, v.count)] - v.bounds[n]) * 1000)
  })
  v.runs.push(run)
  ensureTicker()
  return run
}

/**
 * Start a run at piece `n`, for the request `me` (none for a head cut). `limit` ends the run before that piece even when
 * nothing is there yet: a head cut ahead of the play stops at its last piece.
 *
 * Two screens on the same converted episode share this job, and each asks for its own place in it. This used to kill the
 * one run there was and start it again at the other screen's piece, every 60 ms each way, so neither screen ever got a piece
 * and both gave up after two minutes (B8). Now a run that another waiting request depends on, or that a player read within
 * RUN_HOLD_MS, is left running and the new one is started beside it; the runs' ranges never overlap, so two ffmpeg never
 * write the same piece. Only a run nobody is reading -- the place a single viewer has just seeked away from -- is stopped.
 */
function startRun(j: Job, n: number, limit = Infinity, me?: symbol): Run | null {
  const v = j.vod!
  // Background work does not start while somebody is watching (see beginPlayback): the box has four cores, and the one the
  // player needs is the one a copy cut for another episode is using.
  if (!backgroundRunAllowed(j)) return null
  if (j.capLow) liftCap(j)
  scanDone(j)
  const now = Date.now()
  const others = [...v.waiting].filter(([k, m]) => k !== me && !v.done.has(m)).map(([, m]) => m)
  const waitedOn = (r: Run) => others.some((m) => covers(v, r, m))
  const held = (r: Run) => waitedOn(r) || now - r.usedAt < RUN_HOLD_MS
  let live = liveRuns(v)
  for (const r of live) if (!held(r)) r.proc.kill('SIGKILL')
  live = live.filter(held)
  if (live.length >= MAX_RUNS) {
    // The run read least lately that no request is waiting on makes way. When every one has a request waiting on it, this
    // request waits its turn instead of taking a run away from somebody who is waiting too.
    const spare = live.filter((r) => !waitedOn(r)).sort((a, b) => a.usedAt - b.usedAt)[0]
    if (!spare) return null
    spare.proc.kill('SIGKILL')
    live = live.filter((r) => r !== spare)
  }
  // Stop where the next piece already exists, or where another run begins, instead of making it again.
  const fence = Math.min(limit, ...live.map((r) => r.from).filter((f) => f > n))
  let stopAt = n + 1
  while (stopAt < v.count && stopAt < fence && !v.done.has(stopAt)) stopAt++
  // A run below this one that would carry on into it must not: a copied piece is written straight into its final name, so
  // two runs reaching the same piece would write over each other. When a request is waiting on that run (another screen),
  // it is started again to stop where this one begins; when none is, it is the place this viewer has just seeked away
  // from, and it simply stops.
  for (const r of live) {
    if (!(r.from < n && r.stopAt > n)) continue
    r.proc.kill('SIGKILL')
    const at = vodNext(v, r)
    if (waitedOn(r) && at < n) launch(j, at, n, r.askedTo).usedAt = r.usedAt
  }
  return launch(j, n, stopAt, Number.isFinite(limit) ? limit - 1 : n)
}

/** A hardware encode's failure, as ffmpeg words it. A run that ended for any other reason is not the GPU's fault (B94). */
const HW_FAULT = /qsv|vaapi|\bmfx|libva|hwupload|hw_?device|hw ?frames?|hwaccel|device creation|opening encoder|initializing output stream/i

/**
 * The path of segment `file`, encoding it first if it is not there yet. ffmpeg runs from the segment the viewer asked for
 * (a seek, a resume, a TV jumping ahead), not always from the start, so jumping anywhere costs about a second.
 * undefined: this job has no on-demand playlist (the caller serves the file from disk); null: no such segment.
 */
export async function vodSegment(torrentId: number, fileIndex: number, file: string, signal: AbortSignal, audio = 0, hdr = false, encode = false, maxH = 0): Promise<string | null | undefined> {
  const j = jobs.get(jobKey(torrentId, fileIndex, audio, hdr, encode, maxH))
  // A player is on this job: the cap and the prebuild both read `touched`. A job made in the background (a plan or a head
  // cut ahead of the play) is the play's from here, at the play's priority; any other job keeps the priority planCap gave
  // it (a second screen stays niced).
  if (j) { j.touched = Date.now(); joinPlay(j); j.played = true }
  const v = j?.vod
  if (j && !v) {
    // A forward-only remux, served from disk by the caller: how far the player has read is what holds it or lets it go
    // (I16), at once when the player has caught up with a held one rather than on the next tick.
    const r = /^seg(\d{5})\.(?:ts|m4s)$/.exec(file)
    if (r) { j.readSeg = Math.max(j.readSeg ?? -1, Number(r[1])); if (j.paused) paceRemux(j) }
    return undefined
  }
  if (!j || !v) return undefined
  const m = /^seg(\d{5})\.ts$/.exec(file)
  const n = m ? Number(m[1]) : -1
  if (n < 0 || n >= v.count) return null
  if (j.openedAt && j.firstAsk === undefined) j.firstAsk = n
  const deadline = Date.now() + 120_000
  const asked = Date.now()
  const me = Symbol('request')
  /** The run this request started, if it had to start one: how that run ends says whether the piece failed. */
  let mine: Run | null = null
  v.waiting.set(me, n)
  try {
    for (;;) {
      // The job was stopped under this request (the torrent removed, the rendition dropped): no run is started for it.
      if (jobs.get(j.key) !== j) throw new Error('the conversion was stopped')
      if (signal.aborted) {
        // The player went elsewhere (a seek): what it was waiting on is nobody's any more, unless another request is on it.
        for (const r of v.runs) if (covers(v, r, n) && ![...v.waiting].some(([k, o]) => k !== me && covers(v, r, o))) r.usedAt = 0
        throw new Error('aborted')
      }
      refresh(j)
      // Whichever run makes this piece, it is being read: it is held for this player, and not paused while it is ahead.
      for (const r of v.runs) if (n >= r.from && n < r.stopAt) { r.askedTo = Math.max(r.askedTo, n); r.usedAt = Date.now() }
      if (v.done.has(n)) {
        // A segment the encoder was not ready with is a hitch on screen: the player had nothing to play for that wait. Recorded
        // with the job it came from, so a slow CPU (every segment late) looks nothing like one late seek.
        const waited = Date.now() - asked
        if (waited > 600) {
          // How late the box itself was. The player asks for this before it blames the line (see hlsLateness): on 2026-11-04
          // the line was gigabit, the file local, and every step down the ladder started another encoder.
          j.late = waited; j.lateAt = Date.now()
          hitch('hls', 'player waited for a segment', { torrent: torrentId, file: fileIndex, seg: n, waitedMs: waited, made: v.done.size, of: v.count })
        }
        return segPath(j, n)
      }
      if (!v.runs.some((r) => covers(v, r, n))) {
        if (mine && !mine.exited) { await sleep(60); continue } // it has ended, and how it ended is a moment away
        if (mine && !mine.signal) {
          // A hardware encode that passed its probe can still stumble on one file. That file is rebuilt on the CPU once
          // instead of failing the play -- but only when ffmpeg ended on its own with an error that names the hardware. A run
          // that was stopped on purpose, or whose input gave up, is no reason to take the GPU away (B94).
          const said = mine.said
          if (v.rebuild && !v.retried && mine.code !== 0 && HW_FAULT.test(said)) { v.retried = true; await v.rebuild(said); mine = startRun(j, n, Infinity, me); continue }
          diag('hls', 'gave up on a segment: ffmpeg stopped before it was made', { torrent: torrentId, file: fileIndex, seg: n, made: v.done.size, of: v.count, copy: !!v.copy, encode, maxH, retried: !!v.retried, code: mine.code ?? null, waitedMs: Date.now() - asked }, 'error')
          throw new Error('ffmpeg failed')
        }
        mine = startRun(j, n, Infinity, me) ?? mine
      }
      if (Date.now() > deadline) {
        diag('hls', 'gave up on a segment after two minutes', { torrent: torrentId, file: fileIndex, seg: n, made: v.done.size, of: v.count, copy: !!v.copy, encode, maxH, running: liveRuns(v).length, runFrom: liveRuns(v)[0]?.from ?? null }, 'error')
        throw new Error('Timed out starting transcode')
      }
      await sleep(60)
    }
  } finally { v.waiting.delete(me) }
}

/**
 * Every two seconds while any run is going: pause the runs that are far ahead of what anyone asked for (I16), and lift a
 * job that was only below the play because of the job cap once the cap allows it (B42).
 */
let ticker: NodeJS.Timeout | null = null
function ensureTicker() { if (!ticker) ticker = setInterval(tickRuns, 2000).unref() }
function tickRuns() {
  let going = false
  for (const j of [...jobs.values()]) {
    if (j.capLow) liftCap(j)
    const v = j.vod
    if (!v) { if (paceRemux(j)) going = true; continue }
    for (const r of liveRuns(v)) {
      going = true
      try { refresh(j) } catch { continue }
      const waited = [...v.waiting.values()].some((m) => covers(v, r, m))
      if (!waited && vodNext(v, r) > r.askedTo + LEAD) r.proc.kill('SIGKILL') // started again where the next ask finds a gap
    }
  }
  if (!going && ticker) { clearInterval(ticker); ticker = null }
}

/** The last piece a forward-only remux has finished, from its own playlist; -1 before the first. */
function remuxWritten(dir: string): number {
  try {
    const last = [...readFileSync(join(dir, 'index.m3u8'), 'utf8').matchAll(/seg(\d{5})\.(?:ts|m4s)/g)].pop()
    return last ? Number(last[1]) : -1
  } catch { return -1 }
}

/**
 * Hold a forward-only remux that is far ahead of the player, or let a held one go once the player has caught up (I16). A
 * remux nobody has asked a piece of yet counts as read to -1, so one made ahead of a play stops two minutes in. true while
 * its ffmpeg is still there (held or not), which keeps the ticker going.
 */
function paceRemux(j: Job): boolean {
  const proc = j.proc
  if (!proc || proc.exitCode !== null || proc.signalCode !== null || j.stopping || jobs.get(j.key) !== j) return false
  const ahead = remuxWritten(j.dir) - (j.readSeg ?? -1)
  if (!j.paused && ahead > REMUX_LEAD) {
    if (proc.kill('SIGSTOP')) { j.paused = true; diag('hls', 'held a remux that is far ahead of the player', { job: j.key, ahead }) }
  } else if (j.paused && ahead <= REMUX_RESUME) {
    proc.kill('SIGCONT'); j.paused = false
    diag('hls', 'the player caught up with a held remux: it carries on', { job: j.key, ahead })
  }
  return true
}

/** A job running below the play because the box was over its cap: raised once the cap no longer calls for it (B42). */
function liftCap(j: Job) {
  if (jobs.get(j.key) !== j || j.background) return
  const plan = planCap([...jobs].map(([key, o]) => ({ key, touched: o.touched, enc: !!o.enc })), config.transcode.maxJobs, j.key, !!j.enc, Date.now())
  if (!plan.low && !plan.close.length) raise(j)
}

/** Full priority from here: the next run gets every decode thread and no nice, and a run started low makes way for it. */
function raise(j: Job) {
  if (!j.low && !j.capLow) return
  j.low = false; j.capLow = false
  if (j.vod) for (const r of liveRuns(j.vod)) if (r.low) r.proc.kill('SIGKILL') // the next piece asked for starts it again
  hitch('encode', 'a conversion that started below the play is at full priority now', { job: j.key })
}

/** A play has reached a job made in the background (the prebuild's plan, or a head cut): it is the play's now (B38). */
function joinPlay(j: Job) {
  if (!j.background) return
  j.background = false
  j.joined?.()
  j.capLow = !!j.enc && enforceJobCap(j.key, true)
  if (!j.capLow) raise(j) // a background job is always low, so this lifts it
}

/** The complete playlist of a job made by ensureHls, or null when that job plays from disk as it is written. */
export function vodPlaylist(torrentId: number, fileIndex: number, audio = 0, hdr = false, encode = false, maxH = 0): string | null {
  const v = jobs.get(jobKey(torrentId, fileIndex, audio, hdr, encode, maxH))?.vod
  if (!v) return null
  const len = (n: number) => Math.max(0.001, v.bounds[n + 1] - v.bounds[n])
  let longest = SEG
  for (let n = 0; n < v.count; n++) longest = Math.max(longest, len(n))
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${Math.ceil(longest)}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS']
  for (let n = 0; n < v.count; n++) lines.push(`#EXTINF:${len(n).toFixed(3)},`, `seg${String(n).padStart(5, '0')}.ts`)
  lines.push('#EXT-X-ENDLIST')
  return lines.join('\n') + '\n'
}

/**
 * How late the box itself was in making this file's pieces: `lateMs` is the longest the player was kept waiting for a
 * segment in the last `withinMs`, and `encoding` says whether a conversion was still running when it was asked.
 *
 * This is the difference between a slow connection and a box that is behind, and the player could not tell them apart: on
 * 2026-11-04 it played 960p over gigabit ethernet from a fully downloaded file, stalled on segments the box had not made
 * yet, read that as "a connection slower than the file" and stepped the picture down three times -- each rung starting a
 * fresh encoder from a new offset and making the lateness worse. A stall the box caused is not evidence about the line.
 */
export function hlsLateness(torrentId: number, fileIndex: number, withinMs = 45_000) {
  const now = Date.now()
  const prefix = `${torrentId}:${fileIndex}:`
  let lateMs = 0, agoMs: number | null = null, encoding = false
  for (const [key, j] of jobs) {
    if (!key.startsWith(prefix)) continue
    if (j.enc && j.vod && liveRuns(j.vod).length) encoding = true
    if (!j.late || !j.lateAt || now - j.lateAt > withinMs) continue
    if (j.late > lateMs) { lateMs = j.late; agoMs = now - j.lateAt }
  }
  return { lateMs, agoMs, encoding }
}

/** Every HLS job running now, and how far each has got: enough to tell a job that is encoding faster than it plays from one that is not. */
export function hlsSummary() {
  return [...jobs.entries()].map(([key, j]) => ({ job: key, segs: j.vod ? j.vod.done.size : null, of: j.vod ? j.vod.count : null, running: (!!j.proc && j.proc.exitCode === null) || (!!j.vod && liveRuns(j.vod).length > 0), paused: !!j.paused, runs: j.vod ? liveRuns(j.vod).length : 0, low: !!j.low, dir: j.dir }))
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * How far the pieces of this file have got, so the player can tell a box that is still cutting an episode from one that has
 * stopped: a cold play is served the pieces as they are made, and hls.js runs out of patience long before a 1080p copy is
 * finished. `made` of `of` pieces, taken from the job furthest along for this file. null: nothing is being made for it.
 */
export function hlsBuild(torrentId: number, fileIndex: number): { made: number; of: number; running: boolean } | null {
  let best: { made: number; of: number } | null = null
  let running = false
  for (const [key, j] of jobs) {
    if (!j.vod) continue
    const [t, f] = key.split(':')
    if (Number(t) !== torrentId || Number(f) !== fileIndex) continue
    const made = j.vod.done.size, of = j.vod.count
    if (!best || made > best.made) best = { made, of }
    if (liveRuns(j.vod).length) running = true
  }
  // `running`: an ffmpeg is cutting this file's pieces right now. The player reads it before it gives up on a start that is
  // late: a box that is still working is waited for, not asked to begin again (see stuckT in public/app.js).
  return best ? { ...best, running } : null
}

/** How many pieces past the first one asked for must be on disk before a play counts as under way: about a minute. */
export const WARM_PIECES = 15
/** And never longer than this after the play opened, whatever the pieces say: the gate below must lapse on its own. */
export const WARM_MAX_MS = 120_000

/**
 * Whether a play of this file is still waiting for its first minute of pieces.
 *
 * Measured on the box 2026-11-18: a never-played 5.1 episode on the USB pool took 34-70 s to its first frame, while one
 * already played took 7 s. Cutting a piece is ~133 ms on an idle box; what was slow was that three other whole-file reads
 * started at the same moment as the first piece -- the embedded subtitle read out in full, the subtitle-sync decode of the
 * whole sound track, and for a file not planned yet the keyframe read -- and on a drive that does ~79 MB/s with a heavy seek
 * cost, four readers of one file get a fraction each (81% of the time stalled, 26 MB/s). So for as long as this says yes,
 * the reads that are not the picture wait (see the subtitle routes in server.ts), and the drive belongs to the first pieces.
 */
export function warming(torrentId: number, fileIndex: number, now = Date.now()): boolean {
  for (const [key, j] of jobs) {
    const [t, f] = key.split(':')
    if (Number(t) !== torrentId || Number(f) !== fileIndex) continue
    const v = j.vod
    if (!v || !j.openedAt || now - j.openedAt > WARM_MAX_MS) continue
    // Opened, and no piece asked for yet: the playlist and its first piece are on their way, and nothing is known.
    if (j.firstAsk === undefined) return true
    try { refresh(j) } catch { continue }
    const end = Math.min(v.count, j.firstAsk + WARM_PIECES)
    for (let n = j.firstAsk; n < end; n++) if (!v.done.has(n)) return true
  }
  return false
}

/** /info opened this file for a player on this job: the warming gate starts again from here. */
export function notePlayOpen(torrentId: number, fileIndex: number, audio = 0, hdr = false, encode = false, maxH = 0, unlessOpen = false) {
  const j = jobs.get(jobKey(torrentId, fileIndex, audio, hdr, encode, maxH))
  if (!j) return
  if (unlessOpen && j.openedAt && Date.now() - j.openedAt < WARM_MAX_MS) return
  j.openedAt = Date.now()
  j.firstAsk = undefined
}

// ---- keyframes: where a copied picture can be cut ---------------------------------------------------------------
const kfRoot = () => join(config.dataDir, 'keyframes')
const kfBusy = new Map<string, Promise<number[] | null>>()

/**
 * Where the picture's keyframes are, in seconds, for a file that has finished downloading. Read from the packets alone --
 * ffprobe demuxes the file and decodes nothing -- so it costs the box a read of the file and almost no CPU, and it is kept
 * on disk, so it is read once per file and survives a restart. `source` is the file on disk when the caller knows it
 * (a plain read is quicker than going through the stream endpoint); otherwise the stream endpoint is used.
 */
export function keyframes(torrentId: number, fileIndex: number, source?: string, end?: number, low = false): Promise<number[] | null> {
  const key = `${torrentId}-${fileIndex}`
  const file = join(kfRoot(), `${key}.json`)
  // A list that stops well short of the end of the film is a read that was cut off (a killed ffprobe, an endpoint that gave
  // up halfway). It is neither kept nor used: a plan built on it ends in one piece spanning the whole rest of the film (43
  // minutes of it on the Single Ladies premiere), and the playlist's timeline then disagrees with the media it points at.
  const cut = (k: number[]) => !!end && k[k.length - 1] < end - 6 * SEG
  try { const k = JSON.parse(readFileSync(file, 'utf8')); if (Array.isArray(k) && k.length) { if (!cut(k)) return Promise.resolve(k); rmSync(file, { force: true }) } } catch { /* not read yet */ }
  let p = kfBusy.get(key)
  if (!p) {
    const input = source && existsSync(source) ? source : rawUrl(torrentId, fileIndex)
    // Read in the background (prebuild), it runs niced so that it gives the cores to anything a person is waiting for. Not
    // in the idle disk class: a play that arrives for this same file joins this read, and must not be starved behind itself.
    const args = ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', input]
    p = (low && NICE ? execFileP('nice', ['-n', '19', 'ffprobe', ...args], { timeout: 10 * 60_000, maxBuffer: 64 << 20 }) : execFileP('ffprobe', args, { timeout: 10 * 60_000, maxBuffer: 64 << 20 }))
      .then(({ stdout }) => {
        const k = [...new Set(stdout.split('\n').filter((l) => /,K/.test(l)).map((l) => Number(l.split(',')[0])).filter(Number.isFinite))].sort((a, b) => a - b)
        if (!k.length) return null
        // Nothing is written for a list that plainly stopped early: reading it again on the next ask is cheaper than a plan
        // the player cannot seek in for the life of the file.
        if (cut(k)) { hitch('hls', 'the keyframe read stopped short of the end, not keeping it', { torrentId, fileIndex, lastKf: k[k.length - 1], end, kept: k.length }); return null }
        mkdirSync(kfRoot(), { recursive: true })
        writeFileSync(file, JSON.stringify(k))
        return k
      })
      .catch((e) => { hitch('hls', 'could not read the keyframes', { torrentId, fileIndex, why: redact(String(e.message)).slice(0, 200) }); return null })
      .finally(() => kfBusy.delete(key))
    kfBusy.set(key, p)
  }
  return p
}
export function forgetKeyframes(torrentId: number, files?: number[]) {
  if (!existsSync(kfRoot())) return
  for (const name of readdirSync(kfRoot())) {
    const o = fileOf(name)
    if (o && o.t === torrentId && (!files || files.includes(o.f))) rmSync(join(kfRoot(), name), { force: true })
  }
}

/**
 * Where each piece of a copied picture starts, plus the end: the first keyframe at least `seg` seconds after the start
 * of the piece before. A copied picture can only begin on a keyframe, so these are the only places a piece can be cut,
 * and cutting there means every piece can be made on its own, in any order -- which is what lets a seek go anywhere.
 */
export function copyBounds(kf: number[], end: number, seg = SEG): number[] | null {
  const k = kf.filter((t) => Number.isFinite(t) && t < end).sort((a, b) => a - b)
  if (!k.length || !(end > k[0])) return null
  const b = [k[0]]
  for (const t of k) if (t - b[b.length - 1] >= seg) b.push(t)
  if (b.length > 1 && end - b[b.length - 1] < 1) b.pop() // a sliver at the very end joins the piece before it
  b.push(end)
  // A final piece several segments long is not a plan, it is a read that stopped early: no player can seek inside it and
  // the playlist it produces cannot be walked. Refusing it here sends the caller to the remux that grows from the start.
  if (b.length > 2 && end - b[b.length - 2] > 3 * seg) return null
  return b
}

/**
 * The copy plan a probe justifies, or null. One place decides it, so that a probe which failed can never turn into a seek
 * target: a timed-out ffprobe leaves no duration, and no duration means no plan -- not a guessed one. `complete` is the
 * caller's own knowledge that the file is whole, and `kf` the keyframe list, which is null when it could not be read.
 *
 * This is the single gate the Single Ladies stall came through: report #12 shows ffprobe killed at its 120 s budget, and a
 * plan built without a truthful duration is a plan whose every seek lands at the wrong place.
 */
/**
 * Where a copied run asks the demuxer to seek, so that it lands ON the keyframe its first piece starts at, whichever way the
 * demuxer rounds (B44).
 *
 * A seek lands on the keyframe at or before the time it is given -- but ffmpeg itself asks for 3/23 s (0.13 s) earlier than
 * that for a format that cannot seek to a presentation time when the picture has B-frames: an MKV of a normal WEB-DL. Asked
 * for a hair after the keyframe, an MKV landed one keyframe early and an MP4 landed on it, and the cuts can only be right for
 * one of the two. Asked for 0.25 s after it, both land on it. The next keyframe bounds the ask, so it can never land there
 * instead.
 */
export const COPY_SEEK_PAST = 0.25
export function copySeekAt(kf: number[], at: number): number {
  const next = kf.find((t) => t > at + 0.001)
  return at + Math.min(COPY_SEEK_PAST, next === undefined ? COPY_SEEK_PAST : (next - at) * 0.6)
}
/**
 * The cut times of one run, from its first piece `from` to before piece `last`, as the segment muxer counts them: from the
 * first packet it is given, which copySeekAt puts on b[from]. Each cut is then exactly on the keyframe the playlist says
 * the piece starts at.
 */
export const copyCutTimes = (b: number[], from: number, last: number) => b.slice(from + 1, last).map((t) => t - b[from])
/** A run's last piece runs this far past its declared end, so the frames shown just before the cut are never left out. */
export const COPY_TAIL = 1

export function copyPlanFor(kf: number[] | null, p: { duration?: number; startTime?: number }, complete: boolean): number[] | null {
  if (!complete || !kf || !kf.length) return null
  const dur = p.duration
  if (typeof dur !== 'number' || !Number.isFinite(dur) || dur <= 0) return null
  return copyBounds(kf, (p.startTime ?? 0) + dur)
}

/** Where a copied cut records the plan its pieces were cut to, so a later run can tell whether they still line up. */
export const planPath = (dir: string) => join(dir, 'plan.json')

/**
 * The pieces an earlier run already cut into this folder, when they were cut to exactly this plan -- or null when the
 * folder holds a different one and has to go.
 *
 * The folder used to be wiped whenever a job was made, which threw away work the box had already paid for: 2026-11-12 the
 * log said `made 1 of 589` at the moment of a play while hls/1903475-2 held 54 of 589 pieces, and the whole episode was cut
 * again from the first piece under a player that was waiting. Only a CSV the segment muxer wrote counts as whole -- it
 * writes straight into the final name, so a file on its own may be half of a piece.
 */
export function adoptCopy(dir: string, bounds: number[]): Set<number> | null {
  try {
    const old: unknown = JSON.parse(readFileSync(planPath(dir), 'utf8'))
    if (!Array.isArray(old) || old.length !== bounds.length) return null
    for (let i = 0; i < bounds.length; i++) if (Math.abs(Number(old[i]) - bounds[i]) > 0.001) return null
  } catch { return null }
  const done = new Set<number>()
  for (const f of readdirSync(dir)) {
    if (!/^list\d+\.csv$/.test(f)) continue
    try { for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) { const s = /^seg(\d{5})\.ts,/.exec(line); if (s) done.add(Number(s[1])) } } catch { /* gone */ }
  }
  return done
}

/**
 * Start (or touch) the HLS job. Every picture gets a complete playlist straight away and ffmpeg only works where the
 * viewer is (see vodSegment), so a seek, a resume or a jump backwards is a piece made in about a second wherever it is:
 * - a picture that has to be converted is re-encoded on the CPU, its keyframes forced every SEG seconds;
 * - a picture that is copied (the sound is all that is converted) is cut on its own keyframes, once the file is whole.
 * Only a copied picture still arriving is remuxed from the start as it grows, because its keyframes are not all there yet.
 *
 * `encode` asks for the converted cut even where the picture could be copied: the player cannot decode it (HEVC).
 * `maxHeight` asks for a smaller converted cut (720 or 480, see QUALITIES), with its bitrate capped, for a slow connection.
 */
export async function ensureHls(torrentId: number, fileIndex: number, p: Probe, audio = 0, hdr = false, opts: { complete?: boolean; source?: string; encode?: boolean; maxHeight?: number; lowPriority?: boolean } = {}): Promise<string> {
  const maxH = hdr ? 0 : qualityOf(opts.maxHeight)
  const encodeAsked = (!!opts.encode || maxH > 0) && !hdr
  const key = jobKey(torrentId, fileIndex, audio, hdr, encodeAsked, maxH)
  const dir = jobDir(torrentId, fileIndex, audio, hdr, encodeAsked, maxH)
  let j = jobs.get(key)
  let mine = false
  if (!j) {
    // The key is claimed here, BEFORE anything is awaited, and the one request that claimed it is the one that builds it.
    // The playlist and its first piece are asked for at the same moment, and while the job was only registered after the
    // first awaits, both requests found no job and built one each: two ffprobe walks of the whole 682 MB file and two
    // ffmpeg runs writing into one folder, each wiping it under the other (measured 2026-11-04 14:10-14:11). A second
    // request for a job that is still being made now waits on the first instead of starting a second ffmpeg.
    mine = true
    j = { proc: null, dir, idle: setTimeout(() => {}, 0), torrentId, ready: Promise.resolve(), touched: Date.now(), low: !!opts.lowPriority, key, background: !!opts.lowPriority, fileIndex, audio, hdr, encode: encodeAsked, maxH }
    jobs.set(key, j)
  } else if (!opts.lowPriority) {
    // A play joining a job the prebuild made: it was niced, on one decode thread and in the idle disk class for the whole
    // episode, and could wait out the prebuild's whole keyframe read (B38). From here it is the play's.
    joinPlay(j)
  }
  if (mine) {
    const job = j
    clearTimeout(job.idle)
    // Does this one fit? Asked BEFORE any encoder flags are built, because the answer shapes them: a job that starts over
    // the cap is niced, so the screen already playing keeps the cores (see planCap). A copied picture takes no slot.
    job.enc = !hdr && (encodeAsked || !copyIntoTs(p))
    job.capLow = !opts.lowPriority && enforceJobCap(key, job.enc)
    job.low = !!opts.lowPriority || job.capLow
    // Over the cap because the size this play left was still being read a moment ago: come back for it once it has really
    // been abandoned, so one play cannot hold two encoders for the rest of the episode (see SUPERSEDE_MS). The answer is
    // used: it used to be thrown away, and the new job stayed niced for the rest of the episode (B42).
    if (job.capLow && job.enc) setTimeout(() => { if (jobs.get(key) === job && job.capLow && !enforceJobCap(key, true)) raise(job) }, SUPERSEDE_MS + 500).unref()
    // A play that joins while this background build waits for the keyframe read gets the play's own 20 s wait, counted from
    // when it joined, instead of the rest of a read that can take ten minutes (B38).
    const joined = opts.lowPriority ? new Promise<void>((done) => { job.joined = () => { job.joined = undefined; done() } }) : null
    // A job stopped while it is still being set up (the torrent removed during the keyframe read) is not carried on as an
    // orphan that recreates its folder and runs ffmpeg with nothing to stop it (B97): every await is followed by this.
    const alive = () => { if (jobs.get(key) !== job) throw new Error('stopped while it was being set up') }
    job.ready = (async () => {
    // An HDR source going out as SDR: the GPU tone-maps it where its startup probe proved that (I3), else the CPU's float
    // tone-map does as before (and without zscale the CPU passes it through, as before).
    const toneMap: ToneMap | undefined = p.hdr && !hdr ? { kind: p.hdrKind ?? 'pq', cpu: (await canToneMap()) ? TONEMAP : null } : undefined
    alive()
    const copy = !hdr && !encodeAsked && copyIntoTs(p)
    const outH = Math.min(p.height ?? 720, 1080, maxH || 1080)
    const box = maxH ? QUALITIES[maxH] : null
    // The resize, twice: as whole pixels for the GPU (vpp_qsv and scale_vaapi take numbers, not expressions) and as
    // ffmpeg's own expression for the CPU. A box fits the picture inside it (a 2.40:1 film at "720p" is 1280 wide, not
    // 1728) and never enlarges the source.
    const scaleExpr = box ? `scale=w='min(iw,${box[0]})':h='min(ih,${box[1]})':force_original_aspect_ratio=decrease:force_divisible_by=2`
      : (p.height ?? 0) > outH ? `scale=-2:${outH}` : undefined
    const target = scaleExpr ? scaleTarget(p.width, p.height, box, outH) : null
    // The folder is NOT emptied here: whether what is already in it can be kept depends on the plan worked out below,
    // and pieces already cut are worth more than a clean folder. Each branch wipes when it must (see adoptCopy).
    mkdirSync(dir, { recursive: true })
    // A finished file is read from disk, never through its own range endpoint. ffmpeg can SEEK a file, so a piece asked
    // for at 17:28 costs one seek; over HTTP the same ask walked the source from byte 0 -- 614 MB and 28.5 s for one
    // segment of South Park S29E02 (measured 2026-11-04 14:53:56), which the player spent starving, and every piece made
    // after it was late too. An unfinished file still comes through the range endpoint, exactly as before.
    const disk = opts.complete && opts.source && existsSync(opts.source) ? opts.source : null
    const src = disk ?? rawUrl(torrentId, fileIndex)
    // Built for each run, not once: a job a play has joined, or one the cap has let go, is no longer background work. Only
    // a copy made in the background decodes on one thread (I3): a second screen over the cap is niced, which keeps it below
    // the first, and one thread on top of that made it several times slower than real time.
    const input = () => [...(job.background ? ['-threads', '1'] : []), '-i', src]
    const maps = ['-map', '0:v:0', '-map', `0:a:${audio}?`, '-sn']
    const audioOut = [...AUDIO_LEVEL, '-c:a', 'aac', '-ac', '2', '-b:a', '160k']
    // Decided once per file: the profile does not change while it plays. The GPU when the container has one (see pickEncoder).
    const encOpts = { capped: maxH > 0, scale: target, scaleExpr, toneMap, codec: p.videoCodec, pixFmt: p.pixFmt }
    const enc = !hdr && !copy ? await videoEncode(outH, p.fps, encOpts, SEG) : null
    alive()
    // Held so a failed hardware encode can be rebuilt on the CPU in place (see rebuild below and vodSegment).
    const encRef = { current: enc }
    if (enc) diag('encode', `converting with ${enc.encoder} at ${enc.profile}`, { torrentId, fileIndex, height: outH, ...(maxH ? { quality: maxH } : {}), ...(enc.hwDecode ? { hwDecode: true } : {}), ...(enc.gpuToneMap ? { gpuToneMap: true } : {}) })
    // A copied picture of a whole file: its keyframes, read once, are where the pieces are cut. Waited for a while, since
    // a playlist that can be seeked is worth a few seconds; a read that takes longer carries on behind and the old
    // forwards-only remux is used this once.
    //
    // A copy made in the background has nobody waiting, so it waits for the whole read. The 20 s race used to apply to it
    // too, and a 1.8 GB episode on the household's USB pool takes longer than that to walk: the plan was refused ("the
    // keyframes of this file are not read yet"), the file set aside for six hours, and the play that came later paid for the
    // read itself, at the same moment as its first pieces (2026-11-18, `could not copy an episode ahead of the play`, 588).
    const kfRead = copy && opts.complete && p.duration ? keyframes(torrentId, fileIndex, opts.source, (p.startTime ?? 0) + p.duration, !!opts.lowPriority) : null
    const cutoff = (from: Promise<unknown>) => from.then(() => sleep(20_000)).then(() => null)
    const kf = kfRead ? await Promise.race([kfRead, cutoff(joined ?? Promise.resolve())]) : null
    alive()
    job.joined = undefined
    const copyPlan = copyPlanFor(kf, p, !!opts.complete)
    if (copy && copyPlan) {
      const b = copyPlan
      const count = b.length - 1
      const kfs = kf ?? []
      // Each run asks for its first piece's keyframe so that the demuxer lands ON it, whichever way it rounds, and the cuts
      // after it are measured from there (B44). The segment muxer measures its cut times from the first packet it is given,
      // and the old cuts assumed that packet was one keyframe early, which is where an MKV with B-frames lands; an MP4 lands
      // exactly, so every piece after the first was a whole keyframe interval late and a seek into its start found nothing.
      // -copyts keeps the file's own clock, so pieces cut by different runs join exactly.
      const start = (from: number, stopAt: number) => {
        const last = Number.isFinite(stopAt) ? stopAt : count
        return ['-hide_banner', '-loglevel', 'error', '-ss', copySeekAt(kfs, b[from]).toFixed(3), '-copyts', ...input(), ...maps,
          '-c:v', 'copy', ...audioOut, ...(last < count ? ['-to', (b[last] + COPY_TAIL).toFixed(3)] : []),
          '-muxdelay', '0', '-muxpreload', '0',
          '-f', 'segment', '-segment_format', 'mpegts', '-segment_time_delta', '0.05', '-segment_start_number', String(from),
          ...(last - from > 1 ? ['-segment_times', copyCutTimes(b, from, last).map((t) => t.toFixed(3)).join(',')] : []),
          '-segment_list', join(dir, `list${from}.csv`), '-segment_list_type', 'csv', join(dir, 'seg%05d.ts')]
      }
      const kept = adoptCopy(dir, b)
      if (!kept) { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }) }
      try { writeFileSync(planPath(dir), JSON.stringify(b)) } catch { /* a folder that cannot be written is caught by the build itself */ }
      Object.assign(job, { vod: { count, bounds: b, copy: true, start, runs: [], done: kept ?? new Set(), waiting: new Map(), read: new Map() } satisfies Vod })
    } else if (!hdr && !copy && p.duration && p.duration > 0) {
      rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
      const count = Math.max(1, Math.ceil(p.duration / SEG))
      const bounds = Array.from({ length: count }, (_, n) => n * SEG).concat(p.duration)
      const start = (from: number, stopAt: number) => ['-hide_banner', '-loglevel', 'error', ...(from ? ['-ss', String(from * SEG)] : []), ...encRef.current!.inputArgs, ...input(), ...maps,
        ...encRef.current!.codecArgs, ...encRef.current!.filterArgs, ...audioOut,
        ...(Number.isFinite(stopAt) ? ['-t', String((stopAt - from) * SEG)] : []),
        // The same clock whichever piece ffmpeg began at, so pieces made by different runs join without a jump.
        '-muxdelay', '0', '-muxpreload', '0', '-output_ts_offset', String(from * SEG),
        '-f', 'hls', '-hls_time', String(SEG), '-hls_list_size', '0', '-start_number', String(from),
        '-hls_flags', 'independent_segments+temp_file', '-hls_segment_filename', join(dir, 'seg%05d.ts'), join(dir, `enc${from}.m3u8`)]
      // Only a hardware encode can come back as x264 here: it fails once on this file, the flags are rebuilt and the
      // piece is retried on the CPU (vodSegment asks for this). x264 has nothing below it to fall back to. This file alone
      // goes to the CPU (B94); encode.ts takes the GPU away from every file only once several have failed on it.
      const rebuild = encRef.current && encRef.current.encoder !== 'libx264'
        ? async (why: string) => {
          hardwareFailedOn(`${torrentId}:${fileIndex}`, why)
          encRef.current = await videoEncode(outH, p.fps, { ...encOpts, cpu: true }, SEG)
          diag('encode', `retrying on ${encRef.current.encoder} after a hardware encode failed`, { torrentId, fileIndex })
        }
        : undefined
      // How fast the encoder really is, from runs of a file read off the disk only: a file still arriving times the swarm.
      const pace = disk ? (tookMs: number, videoMs: number) => notePace('segment', tookMs, videoMs, encRef.current?.encoder) : undefined
      Object.assign(job, { vod: { count, bounds, start, runs: [], done: new Set(), waiting: new Map(), read: new Map(), rebuild, pace } satisfies Vod })
    } else {
      // A background copy of a WHOLE file that could not get a plan falls back to remuxing the episode from its first byte,
      // and that ffmpeg then runs for as long as it takes, whatever a player does. Measured 2026-11-12: 3,914,000,000 bytes
      // written into a folder nobody was watching while the episode on screen stalled. A play may do it; nothing else may
      // (a play that joined the build while it waited counts as a play).
      if (job.background && opts.complete && copy && !copyPlan) throw new Error('the keyframes of this file are not read yet: left for the play')
      rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
      const args = ['-hide_banner', '-loglevel', 'error', ...(enc?.inputArgs ?? []), ...input(), ...maps,
        ...(hdr
          ? ['-c:v', 'copy', '-tag:v', 'hvc1',
            '-color_primaries', 'bt2020', '-color_trc', p.hdrKind === 'hlg' ? 'arib-std-b67' : 'smpte2084', '-colorspace', 'bt2020nc']
          : copy ? ['-c:v', 'copy'] : [...enc!.codecArgs, ...enc!.filterArgs]),
        ...audioOut,
        // HDR is copied into fragmented MP4 segments, which is what the player's HEVC support expects; SDR stays in TS.
        ...(hdr
          ? ['-f', 'hls', '-hls_time', '6', '-hls_list_size', '0', '-hls_playlist_type', 'event',
            '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
            '-hls_segment_filename', join(dir, 'seg%05d.m4s'), join(dir, 'index.m3u8')]
          : ['-f', 'hls', '-hls_time', '6', '-hls_list_size', '0', '-hls_playlist_type', 'event',
            '-hls_flags', 'independent_segments', '-hls_segment_filename', join(dir, 'seg%05d.ts'), join(dir, 'index.m3u8')])]
      const proc = spawnFf(args, !!job.low)
      job.proc = proc
      ensureTicker() // paces it against what the player has read (I16)
      let ended: { code: number | null; signal: NodeJS.Signals | null } | null = null
      let failed: Error | null = null
      let up = false
      proc.on('error', (e) => { failed = e })
      proc.on('exit', (code, signal) => {
        ended = { code, signal }
        // A remux of a file still downloading that ends before the file does -- its input gave up at the download edge, or
        // it was killed -- was never started again, and every playlist request kept the dead job alive (B40). The job is
        // let go instead, so the next request starts it again; a playlist that ffmpeg closed at the edge is opened again,
        // or the player would take the download edge for the end of the episode.
        if (!up || job.stopping || jobs.get(key) !== job) return
        if (code === 0 && !signal && (opts.complete || remuxCovers(dir, p.duration))) return // finished: served until the idle timer
        hitch('hls', 'the remux of an unfinished file stopped early: it starts again on the next request', { torrentId, fileIndex, code, signal })
        reopenPlaylist(join(dir, 'index.m3u8'))
        clearTimeout(job.idle)
        jobs.delete(key)
      })
      // This branch has no complete playlist to hand back: the caller's job is done once the first piece and the playlist
      // are on disk, which is what the build itself waits for. An ffmpeg that could not start, was killed, or ended without
      // a piece is a failure at once, not after the full 150 s (B96).
      for (let i = 0; i < 600; i++) {
        alive()
        if (existsSync(join(dir, hdr ? 'seg00000.m4s' : 'seg00000.ts')) && existsSync(join(dir, 'index.m3u8'))) { up = true; return }
        if (failed || ended) throw new Error('ffmpeg failed')
        await new Promise((r) => setTimeout(r, 250))
      }
      throw new Error('Timed out starting transcode')
    }
    })().catch((e) => {
      // A build that failed leaves no claimed key behind: the next ask builds it again rather than waiting on a job that
      // will never arrive.
      if (jobs.get(key) === job) stopJob(key)
      throw e
    })
  }
  armIdle(j, 10 * 60_000)
  await j.ready
  return j.dir
}

/** Whether a remux's playlist reaches the end of the episode (or there is no length to hold it to). */
function remuxCovers(dir: string, duration?: number): boolean {
  if (!duration) return true
  try {
    const secs = [...readFileSync(join(dir, 'index.m3u8'), 'utf8').matchAll(/#EXTINF:([\d.]+)/g)].reduce((n, m) => n + Number(m[1]), 0)
    return secs >= duration - 12
  } catch { return false }
}

/** Take the end marker off a playlist ffmpeg closed early, so the player keeps asking for it instead of ending there. */
function reopenPlaylist(path: string) {
  try {
    const text = readFileSync(path, 'utf8')
    if (text.includes('#EXT-X-ENDLIST')) writeFileSync(path, text.replace(/#EXT-X-ENDLIST\s*/g, ''))
  } catch { /* nothing written yet */ }
}

/**
 * The viewer left the player: the converted copy (temporary, in Flix's own data folder, never in Downloads) is not needed any more, so
 * it goes after a short grace period rather than lingering. Opening the player again within that time cancels it (touchHls resets the timer).
 */
export function releaseHls(torrentId: number, fileIndex: number) {
  for (const [key, j] of jobs) {
    if (!key.startsWith(`${torrentId}:${fileIndex}:`)) continue
    clearTimeout(j.idle)
    // The pieces are kept, not thrown away: a viewer who closes the player and comes back, or steps back to the episode
    // after the next one, was rebuilding from second one every time (2026-12-08: Alone S13E04 restarted from 0:12 on
    // every attempt). The window is the cache's own keepHours, so a re-watch is instant and the guard still trims it.
    j.keepMs = Math.max(1, config.hls.keepHours) * 3600_000
    armIdle(j, 90_000)
  }
}

/**
 * Stop ONE rendition at once, because the player has left it for another one. releaseHls is the wrong tool for that: it
 * gives the job ninety seconds of grace, and a job inside that grace counts as live, so the next size was started over
 * the box's job cap -- 14:53:55 on 2026-11-04: `starting a conversion over the job cap {cap:1,running:3}`, and the viewer
 * waited for every segment after it. Only what is actually abandoned is dropped; the caller names the playlist it left.
 */
export function dropHls(torrentId: number, fileIndex: number, audio = 0, hdr = false, encode = false, maxH = 0) {
  const key = jobKey(torrentId, fileIndex, audio, hdr, encode, maxH)
  if (!jobs.has(key)) return false
  hitch('encode', 'dropped a rendition the player left, to free the slot', { job: key })
  stopJob(key)
  return true
}

export function touchHls(torrentId: number, fileIndex: number, audio = 0, hdr = false, encode = false, maxH = 0) {
  // Every request a player makes says somebody is watching, whether or not the job it asks for is still there: this is
  // what keeps the play lock on for exactly as long as the player keeps asking.
  notePlaying(torrentId, fileIndex)
  const key = jobKey(torrentId, fileIndex, audio, hdr, encode, maxH)
  const j = jobs.get(key)
  if (!j) return false
  // Being watched, not merely existing: touched is what enforceJobCap reads before closing a job to make room, and what
  // the prebuild checks before it starts reading the same disk. It was only ever set when the job was created, so a job
  // playing for half an hour looked idle to both.
  j.touched = Date.now()
  j.played = true
  joinPlay(j)
  armIdle(j, 10 * 60_000)
  return true
}

/**
 * Cut the opening of a copied episode ahead of the play: the first `seconds` of it and no more, at the lowest priority,
 * while the episode before it is still on screen.
 *
 * This is the middle ground between making nothing ahead (the first pieces are cut while the viewer watches a spinner)
 * and making the whole episode (700 MB and a full read of the file for every download). The opening is all a play needs
 * waiting for it: once the player is on the job it asks for pieces ahead of where it is, and ffmpeg cuts those several
 * times faster than they are watched. So the cost is a few minutes of one episode -- about 100 MB at 1080p -- and only
 * one episode holds a head at a time: the head of an episode nobody went on to is dropped when the next one is cut, or
 * after `keepMs`.
 *
 * Needs the job ensureHls made, with a copy plan (a whole file whose picture is copied). A job a player is already on is
 * left alone: its pieces are being made where the viewer is. 'ready' when the opening is all there, 'building' while
 * ffmpeg is on it, 'none' when there is nothing for this to do.
 */
export function buildHead(torrentId: number, fileIndex: number, seconds: number, keepMs: number): 'ready' | 'building' | 'none' {
  const key = jobKey(torrentId, fileIndex)
  const j = jobs.get(key)
  const v = j?.vod
  if (!j || !v || !v.copy || j.played) return 'none'
  for (const [k, o] of [...jobs]) if (k !== key && o.head && !o.played) stopJob(k) // one head at a time
  j.head = true
  armIdle(j, keepMs)
  let want = 0
  while (want < v.count && v.bounds[want] - v.bounds[0] < seconds) want++
  try { scanDone(j) } catch { return 'none' }
  let n = 0
  while (n < want && v.done.has(n)) n++
  if (n >= want) return 'ready'
  if (liveRuns(v).length) return 'building'
  // A file ffmpeg cannot cut is not started again on every ask.
  if ((j.headTries ?? 0) >= 3) return 'none'
  j.headTries = (j.headTries ?? 0) + 1
  // Background work: niced, one decode thread, until a player reaches this job (joinPlay).
  j.low = true; j.background = true
  startRun(j, n, want)
  return 'building'
}

/** Stop cutting ahead, now: the episode on screen is short of something. What was already cut stays. */
export function stopHeadRuns(): number {
  let n = 0
  for (const j of jobs.values()) {
    const runs = !j.head || j.played || !j.vod ? [] : liveRuns(j.vod)
    if (!runs.length) continue
    for (const r of runs) r.proc.kill('SIGKILL')
    j.headTries = Math.max(0, (j.headTries ?? 1) - 1) // stopped on purpose, which is not a failure to count
    n++
  }
  return n
}

/** How many pieces of this file's copied cut are on disk (for the log and the tests), or null when there is no such job. */
export function piecesMade(torrentId: number, fileIndex: number): number[] | null {
  const j = jobs.get(jobKey(torrentId, fileIndex))
  if (!j?.vod) return null
  try { scanDone(j) } catch { /* folder gone */ }
  return [...j.vod.done].sort((a, b) => a - b)
}

// ---- subtitle files that sit beside the video in the torrent ------------------------------------------
export const SUBFILE = /\.(srt|ass|ssa|vtt)$/i
const TWO: Record<string, string> = { en: 'eng', es: 'spa', fr: 'fre', de: 'ger', it: 'ita', pt: 'por', ru: 'rus', ja: 'jpn', ko: 'kor', zh: 'chi', nl: 'dut', sv: 'swe', no: 'nor', da: 'dan', fi: 'fin', pl: 'pol', tr: 'tur', ar: 'ara', he: 'heb', hi: 'hin', cs: 'cze', hu: 'hun', el: 'gre', th: 'tha' }
/** A language guessed from a subtitle file name like "Show.S01E01.English.srt" or "2_Spanish.srt". 'und' when there is no clue. */
export function guessSubLang(name: string): { lang: string; label: string; forced: boolean } {
  const base = name.split('/').pop()!.replace(SUBFILE, '')
  const toks = base.toLowerCase().split(/[^a-z]+/).filter(Boolean)
  const byName = Object.entries(LANG).find(([, n]) => toks.includes(n.toLowerCase()))?.[0]
  const code = byName ?? toks.find((t) => LANG[t] && t !== 'und') ?? toks.map((t) => TWO[t]).find(Boolean) ?? 'und'
  const forced = toks.includes('forced')
  return { lang: code, forced, label: [code === 'und' ? 'Subtitles' : langName(code), forced ? 'Forced' : '', toks.includes('sdh') || toks.includes('cc') ? 'CC' : ''].filter(Boolean).join(' · ') }
}
/**
 * The one subtitle CC shows: a full English one (the file's default first, then the first in the file) before an unlabelled
 * one, which in an English-language show is English too. Never a forced (signs-only) track.
 */
export function bestEnglishSub<T extends { lang: string; forced: boolean; default?: boolean }>(subs: T[]): T | undefined {
  const full = subs.filter((s) => !s.forced)
  const en = full.filter((s) => /^(eng?|en-.*)$/i.test(s.lang))
  return en.find((s) => s.default) ?? en[0] ?? full.find((s) => s.lang === 'und')
}

const xvtt = new Map<string, string>()
/** A subtitle file as WebVTT. Not valid UTF-8 means an old Windows code page, so say so to ffmpeg. */
export async function fileSubtitleVtt(path: string): Promise<string> {
  const hit = xvtt.get(path)
  if (hit !== undefined) return hit
  const buf = await readFile(path)
  let utf8 = true
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { utf8 = false }
  const r = await execFileP('ffmpeg', ['-v', 'error', ...(utf8 ? [] : ['-sub_charenc', 'CP1252']), '-i', path, '-f', 'webvtt', '-'], { timeout: 60_000, maxBuffer: 16 << 20 })
    .catch((e) => { console.warn(`[subs] ${path}: ${String(e.stderr || e.message).slice(0, 200)}`); return null })
  // One that could not be read is tried again on the next ask: kept, a single bad moment left CC empty until a restart.
  if (!r) return VTT_HEAD
  const vtt = r.stdout || VTT_HEAD
  if (xvtt.size > 200) xvtt.delete(xvtt.keys().next().value!)
  xvtt.set(path, vtt)
  return vtt
}

// ---- subtitles ------------------------------------------------------------------------------------------
const VTT_HEAD = 'WEBVTT\n\n'
const vttCache = new Map<string, string>()
const vttBusy = new Map<string, Promise<string>>()

const subsCacheDir = () => join(config.dataDir, 'subs-cache')
/**
 * Where the WebVTT read out of one embedded track is kept, keyed by torrent, file and track.
 *
 * Extracting a whole track is a read of the whole episode, and it was being paid again on every single play: 2026-11-12 the
 * box spent 25-180 s and 1.6 GB through Flix's own range endpoint (the log's `raw open` 8029-<size> then `raw close`
 * sentMb 1659.3) to hand the player a subtitle of a file that is already on the disk, then did it again on the next play.
 * Written once, a read of this file ends it, so the second play starts no ffmpeg at all.
 */
export const subtitleCachePath = (torrentId: number, fileIndex: number, n: number) =>
  join(subsCacheDir(), `${torrentId}-${fileIndex}-${n}.vtt`)

/**
 * What ffmpeg is given to read a track from: the file on disk once it is whole (a seek, not a walk), and only a file still
 * arriving through the range endpoint that feeds it.
 */
export function subtitleInput(torrentId: number, fileIndex: number, complete: boolean, source?: string): string {
  return complete && source && existsSync(source) ? source : rawUrl(torrentId, fileIndex)
}

/**
 * A subtitle track of a file still downloading, read by ONE ffmpeg that follows the download from the first byte.
 *
 * It used to be read again from the start at every 30 s step of the download, each read limited with -t. Two things were
 * wrong with that. ffmpeg does not stop at -t for a subtitle-only output: it waits for the next cue, which near the download
 * edge has not arrived, so the read sat at the edge for up to five minutes and was then thrown away whole (B95). And every
 * step re-read everything before it, several times the episode's size over one download (I18). The follower keeps every cue
 * it has read, waits at the edge for the rest, and hands out what it has at once; if its input gives up (a stalled swarm), it
 * is started again on a later ask and what was read before is kept until the new read passes it.
 */
interface Follower { out: string; best: string; proc: ChildProcess | null; endedAt: number; timer: NodeJS.Timeout | null; stop: () => void }
const followers = new Map<string, Follower>()
/** A follower nobody has asked for in this long is stopped: the player asks every minute and a half while it plays. */
const FOLLOW_IDLE_MS = 10 * 60_000
/** A follower whose input gave up is not started again sooner than this. */
const FOLLOW_RETRY_MS = 30_000
/** The whole cues of what ffmpeg has written so far: it is cut after the last complete one. */
const wholeCues = (out: string) => { if (!out.startsWith('WEBVTT')) return VTT_HEAD; const end = out.lastIndexOf('\n\n'); return end < 0 ? VTT_HEAD : out.slice(0, end + 2) }

async function followSubtitle(torrentId: number, fileIndex: number, n: number, low: boolean): Promise<string> {
  const key = `${torrentId}:${fileIndex}:${n}`
  let fl = followers.get(key)
  if (!fl) {
    const made: Follower = { out: '', best: VTT_HEAD, proc: null, endedAt: 0, timer: null, stop: () => { if (made.timer) clearTimeout(made.timer); made.proc?.kill('SIGKILL') } }
    followers.set(key, made)
    fl = made
  }
  const f = fl
  if (f.timer) clearTimeout(f.timer)
  f.timer = setTimeout(() => { f.stop(); if (followers.get(key) === f) followers.delete(key) }, FOLLOW_IDLE_MS).unref()
  const read = () => { const now = wholeCues(f.out); return now.length > f.best.length ? now : f.best }
  if (f.proc || Date.now() - f.endedAt < FOLLOW_RETRY_MS) return read()
  const args = ['-v', 'error', '-i', rawUrl(torrentId, fileIndex), '-map', `0:s:${n}`, '-flush_packets', '1', '-f', 'webvtt', '-']
  const proc = low && NICE ? spawn('nice', ['-n', '19', 'ffmpeg', ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
    : NICE ? spawn('nice', ['-n', '10', 'ffmpeg', ...args], { stdio: ['ignore', 'pipe', 'ignore'] }) : spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] })
  f.proc = proc
  f.out = ''
  proc.stdout?.on('data', (d: Buffer) => { f.out += String(d) })
  const ended = new Promise<void>((done) => {
    const end = () => { if (f.proc !== proc) return done(); f.best = read(); f.out = ''; f.proc = null; f.endedAt = Date.now(); done() }
    proc.on('exit', end)
    proc.on('error', end)
  })
  // The first ask waits a moment for the cues that are already on the disk, rather than answering with none at all.
  await Promise.race([ended, sleep(4000)])
  return read()
}

/**
 * A subtitle track as WebVTT. A file still downloading is read by a follower that keeps up with the download (see
 * followSubtitle), and the player asks again as the file grows. A finished file is extracted whole, once, and then read
 * from `subsCachePath` for ever after.
 */
export async function subtitleVtt(torrentId: number, fileIndex: number, n: number, progress: number, duration: number, source?: string, low = false, keep = false): Promise<{ vtt: string; complete: boolean }> {
  const complete = progress >= 1
  if (complete) {
    // Read out already: no ffmpeg, and no read of the episode, on any play after the first.
    try { const onDisk = readFileSync(subtitleCachePath(torrentId, fileIndex, n), 'utf8'); if (onDisk.startsWith('WEBVTT')) return { vtt: onDisk, complete } } catch { /* not read out yet */ }
    // The file is whole now: the follower has nothing more to wait for.
    const fl = followers.get(`${torrentId}:${fileIndex}:${n}`)
    if (fl) { fl.stop(); followers.delete(`${torrentId}:${fileIndex}:${n}`) }
  } else {
    if (duration * progress < 30) return { vtt: VTT_HEAD, complete }
    return { vtt: await followSubtitle(torrentId, fileIndex, n, low), complete }
  }
  const key = `${torrentId}:${fileIndex}:${n}:whole`
  const hit = vttCache.get(key)
  if (hit !== undefined) return { vtt: hit, complete }
  let p = vttBusy.get(key)
  if (!p) {
    const args = ['-v', 'error', '-i', subtitleInput(torrentId, fileIndex, complete, source), '-map', `0:s:${n}`, '-f', 'webvtt', '-']
    // A whole track is a read of the whole episode. Read ahead of the play (prebuild) it is niced and in the idle disk class;
    // asked for by a player it is niced only, so it gives way on the cores but is never starved off the drive.
    const run = low && NICE
      ? (IONICE ? execFileP(IONICE, ['-c3', 'nice', '-n', '19', 'ffmpeg', ...args], { timeout: 600_000, maxBuffer: 16 << 20 }) : execFileP('nice', ['-n', '19', 'ffmpeg', ...args], { timeout: 600_000, maxBuffer: 16 << 20 }))
      : NICE ? execFileP('nice', ['-n', '10', 'ffmpeg', ...args], { timeout: 300_000, maxBuffer: 16 << 20 }) : execFileP('ffmpeg', args, { timeout: 300_000, maxBuffer: 16 << 20 })
    p = run
      .then((r) => {
        const vtt = r.stdout || VTT_HEAD
        for (const k of [...vttCache.keys()]) if (k.startsWith(`${torrentId}:${fileIndex}:${n}:`)) vttCache.delete(k)
        vttCache.set(key, vtt)
        // Only a real read is kept: a track ffmpeg could not open must be tried again next time, not pinned as an empty file.
        // `keep` is the player's own request: it is the first play of the file, and without writing it here the whole-file
        // read is paid again on every play after it (the prebuild refuses to run while anything plays, so it never filled it).
        if ((keep || low) && vtt.length > VTT_HEAD.length) {
          try { mkdirSync(subsCacheDir(), { recursive: true }); writeFileSync(subtitleCachePath(torrentId, fileIndex, n), vtt) } catch { /* a full disk is not a failed play */ }
        }
        return vtt
      })
      .catch((e) => { console.warn(`[subs] ${key}: ${redact(String(e.stderr || e.message)).slice(0, 200)}`); return VTT_HEAD })
      .finally(() => vttBusy.delete(key))
    vttBusy.set(key, p)
  }
  return { vtt: await p, complete }
}
