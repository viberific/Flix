/**
 * Trailers as plain video files, for the television.
 *
 * On the phone and in a browser a show's trailer plays in YouTube's own embedded player. On the TV app it never once did:
 * the hold was seen (the poster sank in and popped) but YouTube's player inside the TV's WebView never reported a moving
 * picture, so the card never opened. Episodes, on the other hand, play perfectly in that same WebView, because they are a
 * plain <video> fed by Flix itself. So the television gets its trailers the same way: Flix asks yt-dlp where YouTube keeps
 * the trailer's MP4 and passes the bytes through, and the page plays it in an ordinary <video>.
 *
 * yt-dlp is not part of the image. It is fetched once into DATA_DIR/bin (the standalone build for this machine, which carries
 * its own Python) and refreshed weekly, because YouTube changes and an old yt-dlp stops working. Anything that goes wrong
 * here answers 502 at once, and the page falls back to YouTube's own player as before.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { chmodSync, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { config } from './config.ts'

const BIN_DIR = join(config.dataDir, 'bin')
const BIN = join(BIN_DIR, 'yt-dlp')
const REFRESH_MS = 7 * 86_400_000
const RELEASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/'

/** The standalone build for this machine, or null where there is none. */
function assetName(): string | null {
  if (process.platform !== 'linux') return null
  if (process.arch === 'x64') return 'yt-dlp_linux'
  if (process.arch === 'arm64') return 'yt-dlp_linux_aarch64'
  return null
}

/**
 * How getting the TV's trailers is going, for Settings > Health: the TV only ever sees "it didn't play", so the reason
 * (yt-dlp could not be downloaded, YouTube refused this server, a link that would not download) is kept here.
 */
export const trailerState = {
  installError: null as string | null,
  resolved: 0, failedRuns: 0, failsInARow: 0,
  lastFail: null as { videoId: string; message: string; at: number } | null,
  lastOkAt: 0,
  keepError: null as { videoId: string; message: string; at: number } | null,
}
/** Why yt-dlp could not work out a video, per video: a refusal of the box itself (YouTube's bot check) is not worth asking
    yt-dlp to download it instead, which would only be refused the same way. */
const whyFailed = new Map<string, string>()
const noteFail = (videoId: string, message: string) => {
  whyFailed.set(videoId, message); if (whyFailed.size > 500) whyFailed.delete(whyFailed.keys().next().value!)
  trailerState.failedRuns++; trailerState.failsInARow++
  trailerState.lastFail = { videoId, message: message.slice(0, 300), at: Date.now() }
}
/** How many trailers are kept on the box. */
export function keptCount(): number {
  try { return readdirSync(join(config.dataDir, 'trailers')).filter((f) => f.endsWith('.mp4') && !f.endsWith('.level.mp4')).length } catch { return 0 }
}

let installing: Promise<string | null> | null = null
let installFailedAt = 0
/** The path of a working yt-dlp, fetching (or refreshing) it first when needed. null: none can be had right now. */
export function ytDlp(): Promise<string | null> {
  if (process.env.YTDLP_PATH) return Promise.resolve(process.env.YTDLP_PATH)
  const fresh = existsSync(BIN) && Date.now() - statSync(BIN).mtimeMs < REFRESH_MS
  if (fresh) return Promise.resolve(BIN)
  if (installing) return installing
  // A failed download is not tried again for an hour; a stale copy that still exists is used meanwhile.
  if (Date.now() - installFailedAt < 3600_000) return Promise.resolve(existsSync(BIN) ? BIN : null)
  installing = (async () => {
    const name = assetName()
    if (!name) { trailerState.installError = `no yt-dlp build for ${process.platform}/${process.arch}`; return null }
    try {
      const res = await fetch(RELEASE + name, { signal: AbortSignal.timeout(120_000), redirect: 'follow' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length < 1_000_000) throw new Error(`only ${buf.length} bytes`)
      mkdirSync(BIN_DIR, { recursive: true })
      writeFileSync(BIN + '.new', buf)
      chmodSync(BIN + '.new', 0o755)
      renameSync(BIN + '.new', BIN)
      console.log(`[trailer] yt-dlp fetched (${name}, ${(buf.length / 1e6).toFixed(1)} MB)`)
      trailerState.installError = null
      return BIN
    } catch (e: any) {
      installFailedAt = Date.now()
      console.warn(`[trailer] could not fetch yt-dlp: ${e.message}`)
      trailerState.installError = `could not download yt-dlp from GitHub: ${e.message}`
      return existsSync(BIN) ? BIN : null
    } finally { installing = null }
  })()
  return installing
}

/**
 * Where yt-dlp unpacks itself. The standalone yt-dlp is a one-file bundle: the process started is a small launcher that
 * unpacks Python into a temporary folder and runs it as a child, and ffmpeg runs under that to join picture and sound.
 * Killing the launcher alone left the child downloading, and the unpacked folder (tens of MB) behind each time. So
 * yt-dlp runs in a process group of its own, a timeout stops the whole group (asked first, so the launcher can tidy up,
 * then made to), and its temporary folders are kept here, where prune() clears any left over.
 */
const YT_TMP = join(config.dataDir, 'trailers', '.tmp')
function spawnGroup(cmd: string, args: string[], opts: SpawnOptions): ChildProcess {
  mkdirSync(YT_TMP, { recursive: true })
  return spawn(cmd, args, { ...opts, detached: true, env: { ...process.env, TMPDIR: YT_TMP, TMP: YT_TMP, TEMP: YT_TMP } })
}
/** Stop a process started with spawnGroup and everything under it. */
function stopGroup(p: ChildProcess) {
  const signal = (sig: NodeJS.Signals) => { try { if (p.pid) process.kill(-p.pid, sig) } catch { try { p.kill(sig) } catch { /* gone */ } } }
  signal('SIGTERM')
  setTimeout(() => signal('SIGKILL'), 5000).unref()
}

export interface Direct { url: string; headers: Record<string, string>; type: string; expires: number }
const cache = new Map<string, Direct>()
const inflight = new Map<string, Promise<Direct | null>>()
const failed = new Map<string, number>()
let running = 0
const waiters: (() => void)[] = []
const slot = async () => { while (running >= 2) await new Promise<void>((r) => waiters.push(r)); running++ }
const release = () => { running--; waiters.shift()?.() }

/** Run yt-dlp for one video and read back what it chose: the URL of one MP4 with both picture and sound. */
function resolveWith(bin: string, videoId: string): Promise<Direct | null> {
  return new Promise((done) => {
    // 18 is YouTube's 360p MP4 with sound; then anything up to 720p that is one MP4 file with both. A trailer plays in a
    // 448-pixel card, so 360p is plenty, and one progressive file is what a plain <video> can play without help.
    const args = ['-J', '--no-playlist', '--no-warnings', '--no-progress', '-f', '18/22/best[ext=mp4][vcodec!=none][acodec!=none][height<=720]',
      '--js-runtimes', `node:${process.execPath}`, `https://www.youtube.com/watch?v=${videoId}`]
    const p = spawnGroup(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = '', timedOut = false
    p.stdout!.on('data', (d) => { if (out.length < 8_000_000) out += d })
    p.stderr!.on('data', (d) => { if (err.length < 4000) err += d })
    const kill = setTimeout(() => { timedOut = true; stopGroup(p) }, 45_000)
    p.on('error', (e) => { clearTimeout(kill); noteFail(videoId, `yt-dlp would not start: ${e.message}`); done(null) })
    p.on('close', (code) => {
      clearTimeout(kill)
      if (code !== 0) {
        // The line that says why, not the last one (often a hint about --verbose).
        const lines = err.trim().split('\n'), why = (lines.find((l) => /^ERROR:/.test(l)) ?? lines.pop() ?? '').slice(0, 300)
        console.warn(`[trailer] yt-dlp ${videoId}: exit ${code}: ${why}`)
        noteFail(videoId, timedOut || code === null ? 'yt-dlp took longer than 45 seconds' : why || `yt-dlp exit ${code}`)
        return done(null)
      }
      try {
        const j = JSON.parse(out)
        const f = j.requested_downloads?.[0] ?? j
        const url: string | undefined = f.url
        if (!url || !/^https:\/\//.test(url)) { noteFail(videoId, 'yt-dlp found no single MP4 with picture and sound'); return done(null) }
        trailerState.resolved++; trailerState.failsInARow = 0; trailerState.lastOkAt = Date.now()
        const exp = Number(new URL(url).searchParams.get('expire')) * 1000
        done({ url, headers: f.http_headers ?? j.http_headers ?? {}, type: f.ext === 'webm' ? 'video/webm' : 'video/mp4', expires: Number.isFinite(exp) && exp > 0 ? exp - 10 * 60_000 : Date.now() + 3 * 3600_000 })
      } catch { noteFail(videoId, 'yt-dlp gave an answer that could not be read'); done(null) }
    })
  })
}

/** Where a YouTube video's MP4 is, worked out once and kept until YouTube's link expires. null: it cannot be had. */
export function directTrailer(videoId: string): Promise<Direct | null> {
  if (!/^[\w-]{11}$/.test(videoId)) return Promise.resolve(null)
  const hit = cache.get(videoId)
  if (hit && hit.expires > Date.now()) return Promise.resolve(hit)
  if ((failed.get(videoId) ?? 0) > Date.now() - 30 * 60_000) return Promise.resolve(null)
  const on = inflight.get(videoId)
  if (on) return on
  const job = (async () => {
    const bin = await ytDlp()
    if (!bin) return null
    await slot()
    try {
      const d = await resolveWith(bin, videoId)
      if (d) { cache.set(videoId, d); if (cache.size > 300) cache.delete(cache.keys().next().value!) } else failed.set(videoId, Date.now())
      return d
    } finally { release() }
  })().finally(() => inflight.delete(videoId))
  inflight.set(videoId, job)
  return job
}

/** Forget a link that stopped working (YouTube answered 403), so the next play asks yt-dlp again. */
export function dropDirect(videoId: string) { cache.delete(videoId) }

/* ---------- the bytes, in pieces ----------
 * YouTube's video servers do not keep one long download going: a single request for the whole file was throttled or simply
 * cut off partway, and the television's <video> then stopped in the middle of the trailer ("it starts playing and then cuts
 * out"), or, with a link that had gone stale, never started. So the file is asked for a piece at a time (as yt-dlp itself
 * does), each piece retried, and a link YouTube refuses is worked out afresh and the download carries on from the same
 * byte. And each trailer is kept on the box once it has been fetched whole, so a second play is read from the disk. */
const PIECE = 2 * 1024 * 1024
const TRAILER_DIR = join(config.dataDir, 'trailers')
const KEEP = 200
const KEEP_BYTES = 3 * 1024 ** 3
// `.hd.mp4`: a copy up to 1080p. The copies kept before were YouTube's 360p file (sized for a 448-pixel card), which looked
// soft in the first-download screen's window on a television ("the Flix trailer preview ... is very low resolution"); they
// are no longer read, and go as the folder is pruned.
const fileOf = (videoId: string) => join(TRAILER_DIR, `${videoId}.hd.mp4`)

/** A trailer already kept on the box, or null. */
export function keptTrailer(videoId: string): { path: string; size: number } | null {
  if (!/^[\w-]{11}$/.test(videoId)) return null
  try { const st = statSync(fileOf(videoId)); return st.size > 0 ? { path: fileOf(videoId), size: st.size } : null } catch { return null }
}

/** One piece, bytes a..b of the file, with up to three tries; a refused link is worked out again once. */
async function piece(videoId: string, a: number, b: number, signal?: AbortSignal): Promise<{ buf: Buffer; total: number; type: string }> {
  let refreshed = false
  for (let tries = 0; ; tries++) {
    const d = await directTrailer(videoId)
    if (!d) throw new Error('no direct trailer')
    const headers: Record<string, string> = { ...d.headers, range: `bytes=${a}-${b}` }
    delete headers['Accept-Encoding']; delete headers['accept-encoding']
    try {
      const res = await fetch(d.url, { headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) })
      if ((res.status === 403 || res.status === 410) && !refreshed) { res.body?.cancel().catch(() => {}); dropDirect(videoId); refreshed = true; tries--; continue }
      if (res.status !== 206 && res.status !== 200) { res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`) }
      // Read as it comes: an answer cut off partway still gives what arrived, and the next piece carries on from there.
      const got: Buffer[] = []
      try { for await (const c of res.body as any) got.push(Buffer.from(c)) } catch (e) { if (!got.length) throw e }
      const buf = Buffer.concat(got)
      const total = Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? (res.status === 200 ? buf.length : NaN))
      if (!Number.isFinite(total) || !buf.length) throw new Error('no length')
      // A server that ignored the range sent the whole file: only the asked-for part is used.
      return { buf: res.status === 200 ? buf.subarray(a, b + 1) : buf, total, type: d.type }
    } catch (e) {
      if (signal?.aborted || tries >= 2) throw e
      await new Promise((r) => setTimeout(r, 400 * (tries + 1)))
    }
  }
}

/** The size and type of a trailer's file, from its first piece (which is kept, so the start is not asked for twice). */
export async function trailerHead(videoId: string, signal?: AbortSignal) {
  const first = await piece(videoId, 0, PIECE - 1, signal)
  return { total: first.total, type: first.type, first: first.buf }
}

/** Bytes a..b of a trailer, as a stream fed piece by piece. `first` is the file's opening piece, when already in hand. */
export function trailerBytes(videoId: string, a: number, b: number, first: Buffer | null, signal: AbortSignal): Readable {
  let pos = a
  return Readable.from((async function* () {
    while (pos <= b) {
      if (first && pos < first.length) { const part = first.subarray(pos, Math.min(first.length, b + 1)); pos += part.length; yield part; continue }
      const { buf } = await piece(videoId, pos, Math.min(b, pos + PIECE - 1), signal)
      pos += buf.length
      yield buf
    }
  })())
}

/** `src`'s sound levelled to -20 LUFS (EBU R128, one pass) into `dst`, the picture copied; true when it worked. */
function levelled(src: string, dst: string): Promise<boolean> {
  return new Promise((done) => {
    const p = spawn('nice', ['-n', '19', 'ffmpeg', '-v', 'error', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy',
      '-af', 'loudnorm=I=-20:TP=-2:LRA=11', '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-movflags', '+faststart', '-f', 'mp4', dst], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => { if (err.length < 2000) err += d })
    const kill = setTimeout(() => p.kill('SIGKILL'), 120_000)
    p.on('error', () => { clearTimeout(kill); done(false) })
    p.on('close', (code) => { clearTimeout(kill); if (code !== 0) console.warn(`[trailer] could not level the sound: ${err.trim().split('\n').pop()?.slice(0, 200)}`); done(code === 0) })
  })
}

const saving = new Map<string, Promise<void>>()
let saveChain: Promise<unknown> = Promise.resolve()
/** Fetch a trailer whole onto the box, in the background, one at a time; at most KEEP are kept (the oldest go). */
export function keepTrailer(videoId: string): Promise<void> {
  if (!/^[\w-]{11}$/.test(videoId) || keptTrailer(videoId)) return Promise.resolve()
  const on = saving.get(videoId)
  if (on) return on
  const job = (saveChain = saveChain.catch(() => {}).then(async () => {
    if (keptTrailer(videoId)) return
    mkdirSync(TRAILER_DIR, { recursive: true })
    // The sharp copy first: yt-dlp joins a 1080p picture to its sound. YouTube's one file with both is 360p, and is kept only
    // when that cannot be had (no yt-dlp, or YouTube turned it away).
    if (await downloadTrailer(videoId)) return
    let head
    try { head = await trailerHead(videoId) } catch (e: any) {
      trailerState.keepError = { videoId, message: String(e?.message ?? e).slice(0, 300), at: Date.now() }
      throw e
    }
    if (head.total > 200 * 1024 * 1024) return // not a trailer
    const part = fileOf(videoId) + '.part'
    const out = createWriteStream(part)
    // A disk with no room left says so here. Unheard, it took the whole server down; and the loop below waited for ever.
    let broke: Error | null = null
    out.on('error', (e) => { broke = e })
    try {
      out.write(head.first)
      for (let pos = head.first.length; pos < head.total;) {
        const { buf } = await piece(videoId, pos, Math.min(head.total - 1, pos + PIECE - 1))
        if (broke) throw broke
        if (!out.write(buf)) await new Promise((r) => { out.once('drain', r); out.once('close', r) })
        pos += buf.length
      }
      await new Promise<void>((r, j) => { if (broke) return j(broke); out.once('error', j); out.end((e?: Error | null) => (e ? j(e) : r())) })
      // One trailer is mixed far louder than the next. Kept, its sound is levelled to one loudness (the picture is copied
      // as it is); should ffmpeg fail, the trailer is kept as it came.
      const level = fileOf(videoId) + '.level.mp4'
      if (await levelled(part, level)) { renameSync(level, fileOf(videoId)); rmSync(part, { force: true }) }
      else { rmSync(level, { force: true }); renameSync(part, fileOf(videoId)) }
      prune()
    } catch (e: any) {
      out.destroy(); rmSync(part, { force: true })
      console.warn(`[trailer] could not keep ${videoId}: ${e?.message ?? e}`)
      trailerState.keepError = { videoId, message: String(e?.message ?? e).slice(0, 300), at: Date.now() }
    }
  })).finally(() => saving.delete(videoId)) as Promise<void>
  saving.set(videoId, job)
  return job
}

/** How old a partial file or unpacked folder has to be before prune() takes it for a leftover rather than work under way. */
const STALE_MS = 3600_000

/**
 * At most KEEP trailers are kept on the box: the oldest go. Leftovers go too, once an hour old: yt-dlp's own partial
 * downloads (`.dl.`), a half-written copy (`.part`) or levelling (`.level.mp4`), and folders it unpacked itself into.
 */
function prune() {
  const cutoff = Date.now() - STALE_MS
  try {
    for (const f of readdirSync(TRAILER_DIR)) {
      if (!f.includes('.dl.') && !f.endsWith('.part') && !f.endsWith('.level.mp4')) continue
      const path = join(TRAILER_DIR, f)
      try { if (lstatSync(path).mtimeMs < cutoff) rmSync(path, { force: true }) } catch { /* gone */ }
    }
  } catch { /* nothing kept yet */ }
  try {
    for (const f of readdirSync(YT_TMP)) {
      const path = join(YT_TMP, f)
      try { if (lstatSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true }) } catch { /* gone */ }
    }
  } catch { /* none */ }
  try {
    const all = readdirSync(TRAILER_DIR).filter((f) => f.endsWith('.mp4') && !f.includes('.dl.') && !f.endsWith('.level.mp4'))
      .map((f) => { const st = statSync(join(TRAILER_DIR, f)); return { f, t: st.mtimeMs, size: st.size } }).sort((x, y) => y.t - x.t)
    // The newest, up to KEEP of them and KEEP_BYTES in all (a 1080p copy is several times a 360p one); an old 360p copy
    // (plain .mp4, no longer read) goes with them.
    let bytes = 0
    all.forEach(({ f, size }, i) => {
      bytes += size
      if (i >= KEEP || bytes > KEEP_BYTES || !f.endsWith('.hd.mp4')) rmSync(join(TRAILER_DIR, f), { force: true })
    })
  } catch { /* nothing kept yet */ }
}

/* ---------- yt-dlp fetching a trailer itself ----------
 * Passing YouTube's file through needs one MP4 with both picture and sound that YouTube's servers will hand to the box a
 * piece at a time. YouTube has been taking those single files away from more and more videos, and refusing plain requests
 * for the bytes of others; either way the TV was left with no trailer at all. Then yt-dlp is asked to download the trailer
 * itself -- it knows how YouTube wants to be asked this week, and joins a separate picture and sound with ffmpeg when there
 * is no single file -- and it is kept on the box like any other, and played from there. Picture at most 720p (H.264 first,
 * which every television decodes). Not tried when YouTube refused the box itself (its bot check): that would only be
 * refused again. */
const downloads = new Map<string, Promise<boolean>>()
const downloadFailed = new Map<string, number>()
export function downloadTrailer(videoId: string): Promise<boolean> {
  if (!/^[\w-]{11}$/.test(videoId)) return Promise.resolve(false)
  if (keptTrailer(videoId)) return Promise.resolve(true)
  if (/confirm you.re not a bot|sign in/i.test(whyFailed.get(videoId) ?? '')) return Promise.resolve(false)
  if ((downloadFailed.get(videoId) ?? 0) > Date.now() - 30 * 60_000) return Promise.resolve(false)
  const on = downloads.get(videoId)
  if (on) return on
  const job = (async () => {
    const bin = await ytDlp()
    if (!bin) return false
    await slot()
    const base = join(TRAILER_DIR, `${videoId}.dl`)
    const clean = () => { try { for (const f of readdirSync(TRAILER_DIR)) if (f.startsWith(`${videoId}.dl`)) rmSync(join(TRAILER_DIR, f), { force: true }) } catch { /* none */ } }
    try {
      mkdirSync(TRAILER_DIR, { recursive: true })
      clean()
      const ok = await new Promise<boolean>((done) => {
        const p = spawnGroup('nice', ['-n', '10', bin, '--no-playlist', '--no-warnings', '--no-progress', '--no-mtime', '--max-filesize', '200M',
          // H.264 (every television decodes it) up to 1080p, picture and sound joined; YouTube's single files stop at 360p.
          '-f', 'bv*[ext=mp4][vcodec^=avc1][height<=1080]+ba[ext=m4a]/b[ext=mp4][vcodec^=avc1][height<=1080]/bv*[ext=mp4][height<=1080]+ba[ext=m4a]/bv*[height<=1080]+ba/b',
          '--merge-output-format', 'mp4', '--js-runtimes', `node:${process.execPath}`,
          '-o', `${base}.%(ext)s`, `https://www.youtube.com/watch?v=${videoId}`], { stdio: ['ignore', 'ignore', 'pipe'] })
        let err = '', timedOut = false
        p.stderr!.on('data', (d) => { if (err.length < 4000) err += d })
        const kill = setTimeout(() => { timedOut = true; stopGroup(p) }, 120_000)
        p.on('error', (e) => { clearTimeout(kill); noteFail(videoId, `yt-dlp would not start: ${e.message}`); done(false) })
        p.on('close', (code) => {
          clearTimeout(kill)
          if (code === 0) return done(true)
          const lines = err.trim().split('\n'), why = (lines.find((l) => /^ERROR:/.test(l)) ?? lines.pop() ?? '').slice(0, 300)
          console.warn(`[trailer] yt-dlp could not download ${videoId}: exit ${code}: ${why}`)
          noteFail(videoId, timedOut || code === null ? 'yt-dlp took longer than two minutes to download it' : why || `yt-dlp exit ${code}`)
          done(false)
        })
      })
      const got = ok ? readdirSync(TRAILER_DIR).find((f) => f.startsWith(`${videoId}.dl.`) && /\.(mp4|m4v|mov)$/.test(f) && !f.endsWith('.part')) : null
      if (!got) { downloadFailed.set(videoId, Date.now()); return false }
      const src = join(TRAILER_DIR, got), level = fileOf(videoId) + '.level.mp4'
      if (await levelled(src, level)) renameSync(level, fileOf(videoId))
      else { rmSync(level, { force: true }); renameSync(src, fileOf(videoId)) }
      trailerState.resolved++; trailerState.failsInARow = 0; trailerState.lastOkAt = Date.now()
      console.log(`[trailer] yt-dlp downloaded ${videoId} itself`)
      prune()
      return true
    } catch (e: any) {
      downloadFailed.set(videoId, Date.now())
      console.warn(`[trailer] could not download ${videoId}: ${e?.message ?? e}`)
      return false
    } finally { clean(); prune(); release() }
  })().finally(() => downloads.delete(videoId))
  downloads.set(videoId, job)
  return job
}
