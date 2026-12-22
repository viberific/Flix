import { statfsSync, mkdirSync, readdirSync, renameSync, rmSync, existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { dirname, join } from 'node:path'
import { gpuPresent } from './encode.ts'
import { config } from './config.ts'
import { db, now } from './db.ts'
import { btnState } from './btn/client.ts'
import { qb } from './qb.ts'
import { unsyncedCount } from './seasons.ts'
import { keptCount, trailerState } from './ytdirect.ts'

/** banner: false keeps an issue out of the strip every page shows -- it is listed under Settings only. */
export interface Issue { level: 'bad' | 'warn' | 'info'; title: string; detail: string; link?: string; banner?: boolean; free?: number; total?: number }

/** Binary gigabytes, as every size in the app is shown (the Torrents page's meter included), so no two screens disagree. */
export const GIB = 1073741824
const gb = (n: number) => (n / GIB).toFixed(1) + ' GB'

/** Free and total bytes on the disk the downloads live on (walks up to a folder that exists). Null when it can't be read. */
export function diskInfo(): { free: number; total: number } | null {
  let dir = config.downloadDir
  for (let i = 0; i < 6 && !existsSync(dir); i++) dir = dirname(dir)
  try { const s = statfsSync(dir); return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) } } catch { return null }
}

/** The box's own address on the home network, when LAN_URL names it: what a port forward on the router has to point at. */
function lanHost(): string | null {
  try { return config.lanUrl ? new URL(config.lanUrl).hostname : null } catch { return null }
}

/** The least free space to leave: the larger of MIN_FREE_GB and MIN_FREE_PCT of the disk. */
export function freeFloor(d: { total: number }): number { return Math.max(config.minFreeGb * GIB, (config.minFreePct / 100) * d.total) }

/**
 * What downloads already running still have to fetch. qBittorrent does not set the space aside (preallocate_all is off),
 * so a pack started a minute ago with 35 GB to come has taken nothing yet: judged on free space alone, a second one started
 * beside it passed too, and the two then filled the disk. The sweep reads it from the engine every minute
 * (noteStillToFetch); a download started since is held in `reserved` until a sweep that saw it takes over.
 */
let committed = 0
const reserved: { bytes: number; at: number }[] = []
const RESERVE_MS = 10 * 60_000
/** The sweep's count: bytes Flix's running downloads have left, from an engine list read at `listedAt` (ms). */
export function noteStillToFetch(bytes: number, listedAt = Date.now()) {
  committed = Math.max(0, bytes)
  // A start the list was read after is in `bytes` now; one made while it was being read may not be, so it is kept.
  for (let i = reserved.length - 1; i >= 0; i--) if (reserved[i].at < listedAt) reserved.splice(i, 1)
}
/** A download was just started (or turned back on) that will fetch about this much. */
export function reserveSpace(bytes: number) {
  if (bytes > 0) reserved.push({ bytes, at: Date.now() })
}
/** Bytes still to come for what is already downloading: what free space is about to lose whatever else happens. */
export function stillToFetch(at = Date.now()): number {
  for (let i = reserved.length - 1; i >= 0; i--) if (reserved[i].at < at - RESERVE_MS) reserved.splice(i, 1)
  return committed + reserved.reduce((n, r) => n + r.bytes, 0)
}
/** Free space once what is already downloading has landed. */
export const freeAfterRunning = (d: { free: number }): number => d.free - stillToFetch()

/**
 * Why a file of `needBytes` may not be fetched ahead of time, or null when it may. Two rules, because a percentage alone
 * is not enough on a small disk: 10% of a nearly-full volume can be less than a single episode, so the file also has to
 * fit above the floor that refuses downloads outright. Shared by the prefetch paths and the notice below, so what the
 * page says and what the code does cannot drift apart.
 */
export function prefetchBlocked(d: { free: number; total: number } | null, needBytes: number): string | null {
  if (!d) return null
  const coming = stillToFetch()
  const free = d.free - coming
  const lands = coming > 0 ? ' once what is downloading lands' : ''
  const pct = (free / d.total) * 100
  if (pct < config.auto.pausePct) return `${pct.toFixed(1)}% of storage is free${lands}, and pre-downloading pauses below ${config.auto.pausePct}%`
  if (needBytes > 0 && free - needBytes < freeFloor(d)) return `it would not fit: ${gb(needBytes)} needed, ${gb(Math.max(0, free))} free${lands}`
  return null
}

/** Refuse a download that would leave the disk nearly full; the message is written for the family, not for an admin. */
export function assertSpace(needBytes: number) {
  const d = diskInfo()
  if (d && freeAfterRunning(d) - needBytes < freeFloor(d))
    throw Object.assign(new Error('The server is out of storage right now, so this can’t start. Ask the person who runs Flix to free up some space.'), { statusCode: 507, space: true, need: needBytes })
}

// ---- daily backup of the database (accounts, watch history, settings) -----------------------------------
const backupDir = () => join(config.dataDir, 'backups')
const dayStamp = () => new Date().toISOString().slice(0, 10)

export function lastBackup(): string | null {
  try { return readdirSync(backupDir()).filter((f) => /^flix-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().pop() ?? null } catch { return null }
}

/**
 * One consistent copy per day (VACUUM INTO works while the app is running), keeping the newest 7. Null when there is no
 * file to copy.
 *
 * Made on a thread of its own, with its own connection: copying the whole library can take the box many seconds, and the
 * app has one thread, so done there everything waited for it once a day, the episode being watched included.
 *
 * Written beside its final name and moved there once it is whole. A copy the disk had no room for used to stay under the
 * day's name half written: it counted as that day's backup, and an older good one was cleared away for it.
 */
export async function backupNow(dbPath = process.env.DB_PATH ?? join(config.dataDir, 'flix.db')): Promise<string | null> {
  if (dbPath === ':memory:') return null
  const file = join(backupDir(), `flix-${dayStamp()}.db`), part = file + '.part'
  if (existsSync(file)) return file
  mkdirSync(backupDir(), { recursive: true })
  const clear = () => { for (const f of readdirSync(backupDir())) if (/^flix-.*\.part(-journal)?$/.test(f)) rmSync(join(backupDir(), f), { force: true }) }
  clear() // one that was cut off by a restart
  try {
    await new Promise<void>((ok, no) => {
      const w = new Worker(`const { workerData: d } = require('node:worker_threads'); const { DatabaseSync } = require('node:sqlite')
        const c = new DatabaseSync(d.path); c.exec('PRAGMA busy_timeout = 30000'); c.exec(d.sql); c.close()`,
      { eval: true, execArgv: ['--no-warnings'], workerData: { path: dbPath, sql: `VACUUM INTO '${part.replace(/'/g, "''")}'` } })
      w.on('error', no)
      w.on('exit', (code) => (code ? no(new Error(`the backup stopped early (${code})`)) : ok()))
    })
  } catch (e) { clear(); throw e }
  renameSync(part, file)
  for (const old of readdirSync(backupDir()).filter((f) => /^flix-.*\.db$/.test(f)).sort().slice(0, -7)) rmSync(join(backupDir(), old), { force: true })
  return file
}
export function startBackups() {
  const run = () => { void backupNow().catch((e) => console.warn(`[backup] ${e.message}`)) }
  run()
  setInterval(run, 6 * 3600_000).unref()
}

// ---- what the admin should know about -------------------------------------------------------------------
export async function health(): Promise<Issue[]> {
  const out: Issue[] = []
  if (!config.btn.apiKey) out.push({ level: 'bad', title: 'No BroadcasTheNet key', detail: 'Flix has nothing to show until you paste your BTN API key.', link: '#/admin/settings' })
  else if (btnState.ok === false) {
    const t: Record<string, string> = {
      ip: 'BTN is refusing this server’s address. Approve it from your notices on the BTN site.',
      key: 'BTN says the API key is wrong. Paste it again from your BTN profile.',
      account: 'BTN says the account is disabled.',
      offline: 'Flix can’t reach BTN right now (their site or this server’s internet may be down).',
      error: `BTN returned an error: ${btnState.message}`,
    }
    out.push({ level: btnState.kind === 'offline' ? 'warn' : 'bad', title: 'Trouble talking to BTN', detail: t[btnState.kind ?? 'error'], link: '#/admin/settings' })
  }
  const v = await Promise.race([qb.version().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 3000))])
  if (!v) out.push({ level: 'bad', title: 'The download engine is not answering', detail: 'qBittorrent can’t be reached, so nothing can play. Check that Flix is running, or fix the address under Settings.', link: '#/admin/settings' })
  if (v) {
    // BTN's 1:1 ratio needs other people to be able to connect to us. Behind a closed router/container port, only the 130 hours can be met.
    const r = await Promise.race([qb.reachability().catch(() => null), new Promise<null>((res) => setTimeout(() => res(null), 3000))])
    if (r?.status === 'disconnected') out.push({ level: 'bad', title: 'No internet for downloads', detail: 'qBittorrent reports no network connection, so nothing can download or seed.', link: '#/admin' })
    else if (r?.status === 'firewalled') out.push({ level: 'warn', title: 'Seeding may be limited: the download port looks closed',
      detail: `qBittorrent hasn't seen anyone connect in${r.port ? ` (port ${r.port})` : ''}; this also shows for the first few minutes after a restart. If it stays, uploads are slow and the 1:1 ratio will take far longer. The 130-hour rule still counts, so torrents stay until that is met. The port is now fixed and the app publishes it, so what is left is your router: it has to send ${r.port ?? 'that port'} (TCP and UDP) to ${lanHost() ?? 'this box'}. Flix asks the router to do that itself, which only works if UPnP is switched on there.`, link: '#/admin' })
  }
  const d = diskInfo()
  if (d) {
    const pct = Math.round((d.free / d.total) * 100)
    // Only a real emergency gets a warning (WARN_FREE_PCT, 5% by default), and it stays short.
    if ((d.free / d.total) * 100 < config.warnFreePct) out.push({ level: 'bad', title: 'Storage almost full', detail: `${gb(d.free)} (${pct}%) left. Free up space on the Torrents page.`, link: '#/settings/torrents', free: d.free, total: d.total })
    else if (d.free < freeFloor(d)) out.push({ level: 'info', title: 'New shows paused', detail: `${pct}% of storage is free; new shows wait until it is above ${config.minFreePct}%.` })
    else if (config.auto.enabled && pct < config.auto.pausePct) out.push({ level: 'info', title: 'Pre-downloading is paused', detail: `${pct}% of storage is free; the next episode is not fetched ahead of time below ${config.auto.pausePct}%.` })
  }
  // Started without the graphics device (the box's log had six starts like that): every conversion then runs on the CPU,
  // several times slower, which is when a starting episode waits for its first pieces. Said where it will be seen.
  if (config.transcode.hardware && !gpuPresent()) out.push({ level: 'warn', title: 'Converting without the graphics chip', detail: 'Flix started without access to /dev/dri, so episodes that need converting are done on the CPU and can be slow to start. Give the app the GPU permission (on Umbrel: the app’s settings), then restart it.', link: '#/settings/playback' })
  const reported = (db.prepare('SELECT COUNT(*) AS n FROM reports WHERE resolved_at IS NULL AND created_at > ?').get(now() - 7 * 86400) as any).n as number
  // Settings only: a reported problem is something to read through when you are already in Settings, not a banner over every page.
  if (reported) out.push({ level: 'warn', banner: false, title: `${reported} playback problem${reported === 1 ? '' : 's'} reported`, detail: 'Someone tapped “Something’s wrong”, or an episode failed to start. “Reported problems” below lists which, and each can be resolved there.', link: '#/settings/torrents' })
  if (!config.tmdb.apiKey) out.push({ level: 'info', title: 'Ratings and Trending need a TMDB key', detail: 'Add a free TMDB key under Settings so kids’ accounts hide unsuitable shows automatically and the home screen can show a Trending row.', link: '#/admin/settings' })
  const left = unsyncedCount()
  if (config.btn.apiKey && left > 0) out.push({ level: 'info', title: 'Still building the library', detail: `${left} show${left === 1 ? '' : 's'} left to check with BTN. The home page fills in as they finish.` })
  const tr = trailerIssue()
  if (tr) out.push(tr)
  if (!lastBackup() && (process.env.DB_PATH ?? '') !== ':memory:') out.push({ level: 'warn', title: 'No backup yet', detail: 'Accounts and watch history are backed up once a day; the first one is made shortly after start.' })
  return out
}

/**
 * The TV app plays trailers from copies the server fetches with yt-dlp (ytdirect.ts); the TV itself can only tell that one
 * did not play. When the server has been failing to get them, this says why, in plain words, under Settings only.
 */
export function trailerIssue(): Issue | null {
  const t = trailerState, kept = keptCount()
  const title = 'The TV can’t get trailers'
  if (t.installError && !t.resolved) {
    return { level: 'warn', banner: false, title, detail: `The TV app plays trailers from copies this server downloads with a small tool called yt-dlp, and it can’t be set up: ${t.installError}. Until it can, trailers on the TV show the poster instead. Phones and browsers are not affected.` }
  }
  // A few failures in a row with no success since: something is wrong for every trailer, not just one video.
  if (t.failsInARow < 3 || !t.lastFail) return null
  const m = t.lastFail.message
  const why = /not a bot|sign in to confirm|confirm you.re not/i.test(m)
    ? 'YouTube is asking this server to prove it is not a bot, so it won’t hand trailers over. That usually clears by itself after a while; it lasts longer on a VPN or a shared address.'
    : /HTTP Error 429|too many requests/i.test(m) ? 'YouTube says this server has asked too often and is making it wait.'
    : /took longer than 45 seconds/.test(m) ? 'yt-dlp is taking too long to answer (over 45 seconds), so each attempt is given up. The server may be very busy, or its connection to YouTube slow.'
    : /would not start/.test(m) ? `yt-dlp could not be started on this server (${m}).`
    : /Video unavailable|private video|removed/i.test(m) ? 'YouTube says the trailers asked for recently are unavailable.'
    : `yt-dlp says: “${m}”`
  const when = t.lastOkAt ? ` The last trailer it got was ${ago(t.lastOkAt)}.` : ' It has not managed to get one since the server started.'
  return { level: 'warn', banner: false, title, detail: `${t.failsInARow} trailers in a row could not be fetched for the TV. ${why}${when} ${kept} trailer${kept === 1 ? ' is' : 's are'} already kept on the server and still play.` }
}
function ago(at: number): string {
  const m = Math.round((Date.now() - at) / 60000)
  return m < 2 ? 'just now' : m < 120 ? `${m} minutes ago` : `${Math.round(m / 60)} hours ago`
}
