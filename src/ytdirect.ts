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
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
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
    if (!name) return null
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
      return BIN
    } catch (e: any) {
      installFailedAt = Date.now()
      console.warn(`[trailer] could not fetch yt-dlp: ${e.message}`)
      return existsSync(BIN) ? BIN : null
    } finally { installing = null }
  })()
  return installing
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
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', (d) => { if (out.length < 8_000_000) out += d })
    p.stderr.on('data', (d) => { if (err.length < 4000) err += d })
    const kill = setTimeout(() => p.kill('SIGKILL'), 45_000)
    p.on('error', () => { clearTimeout(kill); done(null) })
    p.on('close', (code) => {
      clearTimeout(kill)
      if (code !== 0) { console.warn(`[trailer] yt-dlp ${videoId}: exit ${code}: ${err.trim().split('\n').pop()?.slice(0, 300)}`); return done(null) }
      try {
        const j = JSON.parse(out)
        const f = j.requested_downloads?.[0] ?? j
        const url: string | undefined = f.url
        if (!url || !/^https:\/\//.test(url)) return done(null)
        const exp = Number(new URL(url).searchParams.get('expire')) * 1000
        done({ url, headers: f.http_headers ?? j.http_headers ?? {}, type: f.ext === 'webm' ? 'video/webm' : 'video/mp4', expires: Number.isFinite(exp) && exp > 0 ? exp - 10 * 60_000 : Date.now() + 3 * 3600_000 })
      } catch { done(null) }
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
