import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { mkdirSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { writeFile, rename, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from './config.ts'
import { tvmazeGet, tvmazeNotFound } from './tvmaze.ts'
import { db, now } from './db.ts'
import { getDetails, youtubeId } from './details.ts'

const MAX_BYTES = 8 << 20
const dir = join(config.dataDir, 'art')
mkdirSync(dir, { recursive: true })

db.exec(`CREATE TABLE IF NOT EXISTS art_cache (url_hash TEXT PRIMARY KEY, content_type TEXT NOT NULL, fetched_at INTEGER NOT NULL)`)
// When each file was last served, so files nothing asks for any more can be removed (see pruneArtCache).
try { db.exec('ALTER TABLE art_cache ADD COLUMN used_at INTEGER') } catch { /* already there */ }

/** An IPv6 address as its eight 16-bit groups, or null when it is not one. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, '')
  const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s)
  if (quad) {
    const p = quad.slice(1).map(Number)
    if (p.some((x) => x > 255)) return null
    s = s.slice(0, -quad[0].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const groups = (x: string) => (x ? x.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN)) : [])
  const a = groups(halves[0]), b = halves.length === 2 ? groups(halves[1]) : []
  const fill = 8 - a.length - b.length
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null
  const out = [...a, ...new Array(fill).fill(0), ...b]
  return out.some(Number.isNaN) ? null : out
}

/**
 * Whether an address is one artwork must never be fetched from: loopback, private, link-local, carrier-grade NAT,
 * benchmarking, documentation and multicast ranges, and IPv6 forms that carry an IPv4 address inside them (mapped,
 * compatible, NAT64's 64:ff9b::/96, 6to4's 2002::/16), which are judged by the address they carry. An address that does
 * not parse is refused.
 */
export function isPrivateIp(ip: string): boolean {
  if (ip.includes(':')) {
    const h = v6Groups(ip)
    if (!h) return true
    const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
    if (h.slice(0, 5).every((x) => x === 0) && (h[5] === 0xffff || h[5] === 0)) return isPrivateIp(v4(h[6], h[7])) // ::, ::1, mapped, compatible
    if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return isPrivateIp(v4(h[6], h[7])) // NAT64
    if (h[0] === 0x2002) return isPrivateIp(v4(h[1], h[2])) // 6to4
    return (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0 || (h[0] & 0xff00) === 0xff00 ||
      (h[0] === 0x2001 && h[1] === 0x0db8) || (h[0] === 0x100 && h[1] === 0 && h[2] === 0 && h[3] === 0)
  }
  if (isIP(ip) !== 4) return true
  const [a, b, c] = ip.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
}

/** Only real raster images; SVG (scriptable) is deliberately not accepted. */
export function sniffImage(b: Buffer): string | null {
  if (b.length < 12) return null
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (b.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return null
}
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }

/**
 * One GET, connected to `pinned` when given: the address that was checked, not a second DNS answer. Checking the name and
 * then letting fetch look it up again let a host that answers differently the second time (DNS rebinding) reach an
 * internal address. The whole exchange, body included, has 15 seconds.
 */
function getPinned(u: URL, pinned: { address: string; family: number } | null): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const pin: LookupFunction | undefined = pinned ? ((_host, opts, cb) => {
      if ((opts as any)?.all) (cb as any)(null, [pinned])
      else (cb as any)(null, pinned.address, pinned.family)
    }) : undefined
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { headers: { 'user-agent': 'Flix/0.1', accept: 'image/*' }, lookup: pin }, (res) => {
      res.on('close', () => clearTimeout(timer))
      resolve(res)
    })
    const timer = setTimeout(() => req.destroy(new Error('timed out')), 15_000)
    timer.unref?.()
    req.on('error', (e) => { clearTimeout(timer); reject(e) })
    req.end()
  })
}

/** Fetch an image server-side: http(s) only, no internal addresses, bounded redirects/size/time. */
async function download(url: string, hops = 3): Promise<Buffer> {
  const u = new URL(url)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('unsupported scheme')
  let pinned: { address: string; family: number } | null = null
  if (!config.art.allowPrivateHosts) {
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true })
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('refusing to fetch an internal address')
    pinned = addrs[0]
  }
  const res = await getPinned(u, pinned)
  const status = res.statusCode ?? 0
  if (status >= 300 && status < 400 && res.headers.location) {
    res.resume()
    if (hops <= 0) throw new Error('too many redirects')
    return download(new URL(res.headers.location, u).toString(), hops - 1)
  }
  if (status < 200 || status >= 300) { res.resume(); throw new Error(`HTTP ${status}`) }
  const chunks: Buffer[] = []
  let total = 0
  for await (const c of res) {
    total += c.length
    if (total > MAX_BYTES) { res.destroy(); throw new Error('image too large') }
    chunks.push(Buffer.from(c))
  }
  if (!res.complete) throw new Error('the answer was cut off')
  return Buffer.concat(chunks)
}

/** A queue of at most `n` jobs at once. */
function limiter(n: number) {
  let running = 0
  const waiters: (() => void)[] = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (running >= n) await new Promise<void>((r) => waiters.push(r))
    running++
    try { return await fn() } finally { running--; waiters.shift()?.() }
  }
}
/** Downloads. */
const limited = limiter(4)
/** ffmpeg cutting pictures down: its own slots, so decodes that hang cannot stop every download (see shrink). */
const cutting = limiter(2)

const inflight = new Map<string, Promise<{ path: string; type: string } | null>>()
const failed = new Map<string, number>()

export type ArtKind = 'poster' | 'banner' | 'trailer' | 'still' | 'logo' | 'clean'

// ---- backup artwork -------------------------------------------------------------------------------------
// BTN's own poster/banner come first. When they are missing, or BTN's image host refuses us, the lookup below finds
// the same show's artwork on TMDB (with a key), fanart.tv, Wikidata and TVmaze (without), asking only the sources that
// can supply the kind wanted (see lookupFallback). Found art is kept for a month, a miss for a day.

db.exec(`CREATE TABLE IF NOT EXISTS art_fallback (series_id INTEGER PRIMARY KEY, poster TEXT, banner TEXT, fetched_at INTEGER NOT NULL)`)
// The show's title as artwork (TMDB's "logo", a transparent PNG in the show's own lettering): '' once looked up and there is none.
try { db.exec('ALTER TABLE art_fallback ADD COLUMN logo TEXT') } catch { /* already there */ }
// Every title logo found, best first (a JSON list; NULL: not looked up with every source yet), and every backdrop with no
// writing on it (TMDB's language-less ones, fanart.tv's), for the screensaver.
try { db.exec('ALTER TABLE art_fallback ADD COLUMN logos TEXT') } catch { /* already there */ }
try { db.exec('ALTER TABLE art_fallback ADD COLUMN clean TEXT') } catch { /* already there */ }
// When a lookup some source failed during is to be tried again (unix seconds); NULL when every source answered.
try { db.exec('ALTER TABLE art_fallback ADD COLUMN retry_at INTEGER') } catch { /* already there */ }
// When each kind (poster, banner, logo, clean) was last looked up, and when one a source failed for is tried again: a JSON
// object (see fallbackFor). NULL on a row from before kinds were looked up on their own.
try { db.exec('ALTER TABLE art_fallback ADD COLUMN kinds TEXT') } catch { /* already there */ }

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { 'user-agent': 'Flix/0.1', accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

type Fallback = { poster: string | null; banner: string | null; logo: string | null; logos: string[]; clean: string[] }
const isPng = (l: any) => /\.png$/i.test(String(l?.file_path ?? ''))
const isSvg = (l: any) => /\.svg$/i.test(String(l?.file_path ?? ''))
const byVotes = (a: any, b: any) => (b.vote_average ?? 0) - (a.vote_average ?? 0) || (b.vote_count ?? 0) - (a.vote_count ?? 0)

/** The show on TMDB: by its TVDB id, else its IMDb id, else its name (only an exact match of the name). */
async function tmdbShow(t: { series: string; tvdb_id: number | null; imdb_id: string | null }): Promise<any | null> {
  const { apiKey, apiUrl } = config.tmdb
  const key = `api_key=${encodeURIComponent(apiKey)}`
  // Errors are thrown: TMDB answers an id it does not know with an empty list, so an error is TMDB failing, and the
  // caller must not take it for "no artwork".
  if (t.tvdb_id) { const f = await getJson(`${apiUrl}/find/${t.tvdb_id}?external_source=tvdb_id&${key}`); if (f?.tv_results?.[0]) return f.tv_results[0] }
  if (/^tt\d+$/.test(t.imdb_id ?? '')) { const f = await getJson(`${apiUrl}/find/${t.imdb_id}?external_source=imdb_id&${key}`); if (f?.tv_results?.[0]) return f.tv_results[0] }
  const norm = (x: string) => String(x ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  const q = await getJson(`${apiUrl}/search/tv?query=${encodeURIComponent(t.series)}&${key}`)
  return ((q?.results ?? []) as any[]).find((r) => norm(r.name) === norm(t.series) || norm(r.original_name) === norm(t.series)) ?? null
}

/** The show's logo on Wikidata ("logo image", P154: a file on Wikimedia Commons), found by its IMDb or TVDB id, as a PNG. */
async function wikidataLogos(t: { tvdb_id: number | null; imdb_id: string | null }): Promise<string[]> {
  const base = config.art.wikidataUrl
  if (!base) return []
  const ask = (q: string) => getJson(`${base}/w/api.php?action=query&list=search&srlimit=1&format=json&srsearch=${encodeURIComponent(q)}`).then((r) => r?.query?.search?.[0]?.title as string | undefined)
  const item = (/^tt\d+$/.test(t.imdb_id ?? '') ? await ask(`haswbstatement:P345=${t.imdb_id}`) : undefined) ?? (t.tvdb_id ? await ask(`haswbstatement:P4835=${t.tvdb_id}`) : undefined)
  if (!item || !/^Q\d+$/.test(item)) return []
  const e = await getJson(`${base}/w/api.php?action=wbgetentities&props=claims&format=json&ids=${item}`)
  const files = ((e?.entities?.[item]?.claims?.P154 ?? []) as any[])
    .sort((a, b) => (b.rank === 'preferred' ? 1 : 0) - (a.rank === 'preferred' ? 1 : 0))
    .map((c) => c?.mainsnak?.datavalue?.value).filter((f) => typeof f === 'string' && f.length < 300)
  // Commons draws an SVG out as a PNG at the width asked for.
  return files.map((f) => `${config.art.commonsUrl}/wiki/Special:FilePath/${encodeURIComponent(f.replace(/ /g, '_'))}?width=800`)
}

/** The kinds of picture the backup sources are asked for. */
type FallbackKind = 'poster' | 'banner' | 'logo' | 'clean'
const KINDS: FallbackKind[] = ['poster', 'banner', 'logo', 'clean']
/**
 * A lookup's answer for the kinds it asked every source of (`covered`), and the kinds a source failed for rather than
 * answering (even with nothing): an outage used to come back as "no artwork anywhere" and overwrite good addresses.
 */
type Looked = Fallback & { covered: Set<FallbackKind>; failed: Set<FallbackKind> }

/**
 * The backup sources that can supply `kind`, and only those. Every source used to be asked for every kind (TMDB's show and
 * its image list, fanart.tv, Wikidata, TVmaze's show and its pictures: up to about nine requests a show), whichever one
 * was wanted. Now:
 *   poster   TMDB's show, then TVmaze's show only when TMDB had none;
 *   banner   TMDB's show (its backdrop);
 *   logo     TMDB's show and image list, fanart.tv, then Wikidata only when neither had one;
 *   clean    TMDB's show and image list, fanart.tv, then TVmaze's pictures only when those had fewer than two.
 * What a source answers for another kind on the way (TMDB's show gives a poster and a backdrop at once) is kept too,
 * when every source that kind needs was asked: those kinds are `covered` as well.
 */
async function lookupFallback(seriesId: number, kind: FallbackKind): Promise<Looked> {
  const t = db.prepare('SELECT series, tvdb_id, imdb_id FROM releases WHERE series_id = ? ORDER BY tvdb_id IS NULL LIMIT 1').get(seriesId) as any
  let poster: string | null = null, banner: string | null = null
  const logos: string[] = [], clean: string[] = []
  const covered = new Set<FallbackKind>(), failed = new Set<FallbackKind>()
  if (!t) { KINDS.forEach((k) => covered.add(k)); return { poster, banner, logo: null, logos, clean, covered, failed } }
  const { apiKey, apiUrl } = config.tmdb
  const fanartOk = !!config.art.fanartKey && !!t.tvdb_id, wikiOk = !!config.art.wikidataUrl, mazeOk = !!config.art.tvmazeUrl
  const wantImages = kind === 'logo' || kind === 'clean'
  // Each source: whether it was asked (or there is nothing to ask), and whether it failed.
  let tmdbDone = !apiKey, tmdbFailed = false, imagesDone = !apiKey, imagesFailed = false
  let fanartDone = !fanartOk, fanartFailed = false, wikiDone = !wikiOk, wikiFailed = false
  let mazeShowDone = !mazeOk, mazeShowFailed = false, mazeImagesDone = !mazeOk, mazeImagesFailed = false
  if (apiKey) {
    let hit: any = null
    try {
      hit = await tmdbShow(t)
      if (hit?.poster_path) poster = `${config.art.tmdbImages}/w780${hit.poster_path}`
      if (hit?.backdrop_path) banner = `${config.art.tmdbImages}/w1280${hit.backdrop_path}` // sharp enough for a hero at 1440px
      if (!hit?.id) imagesDone = true // nothing more to ask TMDB
    } catch (e: any) { tmdbFailed = imagesFailed = imagesDone = true; console.warn(`[art] TMDB lookup for series ${seriesId}: ${e.message}`) }
    tmdbDone = true
    if (hit?.id && wantImages) {
      try {
        const im = await getJson(`${apiUrl}/tv/${hit.id}/images?include_image_language=en,null&api_key=${encodeURIComponent(apiKey)}`)
        // Title logos: English first, then ones with no language, most votes first; PNGs, then the SVGs, which TMDB's image
        // server also hands out drawn as a PNG (the same path ending .png) -- many shows' only logo is an SVG, and those
        // shows used to get their name in plain text.
        const all = ((im?.logos ?? []) as any[]).sort((a, b) => (a.iso_639_1 === 'en' ? 0 : 1) - (b.iso_639_1 === 'en' ? 0 : 1) || byVotes(a, b))
        for (const l of all.filter(isPng)) logos.push(`${config.art.tmdbImages}/w500${l.file_path}`)
        for (const l of all.filter(isSvg)) logos.push(`${config.art.tmdbImages}/w500${String(l.file_path).replace(/\.svg$/i, '.png')}`)
        // Backdrops with no writing on them: TMDB marks those with no language.
        for (const b of ((im?.backdrops ?? []) as any[]).filter((b) => !b.iso_639_1 && (b.width ?? 1920) >= 1280).sort(byVotes).slice(0, 3)) clean.push(`${config.art.tmdbImages}/w1280${b.file_path}`)
      } catch (e: any) { imagesFailed = true; console.warn(`[art] TMDB images for series ${seriesId}: ${e.message}`) }
      imagesDone = true
    }
  }
  // fanart.tv, with a key: its HD logos and clear logos (English first), and its show backgrounds, which never carry text.
  if (fanartOk && wantImages) {
    try {
      const f = await getJson(`${config.art.fanartUrl}/tv/${t.tvdb_id}?api_key=${encodeURIComponent(config.art.fanartKey)}`)
      const pick = (xs: any[]) => (xs ?? []).filter((x) => !x.lang || x.lang === 'en' || x.lang === '00').sort((a, b) => (a.lang === 'en' ? 0 : 1) - (b.lang === 'en' ? 0 : 1) || Number(b.likes ?? 0) - Number(a.likes ?? 0))
      for (const l of [...pick(f?.hdtvlogo), ...pick(f?.clearlogo)]) if (typeof l.url === 'string') logos.push(l.url)
      for (const b of ((f?.showbackground ?? []) as any[]).slice(0, 2)) if (typeof b.url === 'string') clean.push(b.url)
    } catch (e: any) {
      // fanart.tv having nothing for the show (404) is an answer.
      if (!/HTTP 404/.test(e.message)) { fanartFailed = true; console.warn(`[art] fanart.tv lookup for series ${seriesId}: ${e.message}`) }
    }
    fanartDone = true
  }
  // Wikidata's own logo for the show, needing no key: asked only for a logo, and only when nothing above had one.
  if (wikiOk && kind === 'logo' && !logos.length) {
    try { logos.push(...await wikidataLogos(t)) } catch (e: any) { wikiFailed = true; console.warn(`[art] Wikidata lookup for series ${seriesId}: ${e.message}`) }
    wikiDone = true
  }
  // TVmaze, needing no key: a poster when TMDB had none, and its "background" pictures, which carry no writing -- the
  // screensaver's picture for a show that TMDB and fanart.tv had too few for (or that Flix has no key for).
  if (mazeOk && ((kind === 'poster' && !poster) || (kind === 'clean' && clean.length < 2))) {
    try {
      const get = (q: string) => tvmazeGet(q).catch((e) => { if (tvmazeNotFound(e)) return null; throw e })
      const q = t.tvdb_id ? `lookup/shows?thetvdb=${t.tvdb_id}` : /^tt\d+$/.test(t.imdb_id ?? '') ? `lookup/shows?imdb=${t.imdb_id}` : `singlesearch/shows?q=${encodeURIComponent(t.series)}`
      let show = await get(`/${q}`)
      if (!show?.image && t.tvdb_id) show = (await get(`/singlesearch/shows?q=${encodeURIComponent(t.series)}`)) ?? show
      const img = show?.image?.original ?? show?.image?.medium
      const https = (u: string) => u.replace(/^http:\/\/static\.tvmaze\.com/, 'https://static.tvmaze.com')
      if (!poster && typeof img === 'string') poster = https(img)
      mazeShowDone = true
      if (!Number.isInteger(show?.id)) mazeImagesDone = true
      else if (kind === 'clean') {
        mazeImagesDone = true
        const all = await get(`/shows/${show.id}/images`) as any[] | null
        const bg = (Array.isArray(all) ? all : []).filter((i) => i?.type === 'background' && typeof i?.resolutions?.original?.url === 'string' && (i.resolutions.original.width ?? 1920) >= 1280)
          .sort((a, b) => (b.main ? 1 : 0) - (a.main ? 1 : 0))
        for (const i of bg.slice(0, 3 - clean.length)) clean.push(https(i.resolutions.original.url))
      }
    } catch (e: any) {
      if (!mazeShowDone) mazeShowFailed = true
      mazeImagesFailed = true
      mazeShowDone = mazeImagesDone = true
      console.warn(`[art] TVmaze lookup for series ${seriesId}: ${e.message}`)
    }
  }
  // A kind is settled by this lookup when every source it needs was asked; a source it needs that failed marks it failed.
  const settle = (k: FallbackKind, done: boolean, bad: boolean) => { if (done) { covered.add(k); if (bad) failed.add(k) } }
  settle('poster', tmdbDone && (!!poster || mazeShowDone), tmdbFailed || mazeShowFailed)
  settle('banner', tmdbDone, tmdbFailed)
  settle('logo', imagesDone && fanartDone && (logos.length > 0 || wikiDone), imagesFailed || fanartFailed || wikiFailed)
  settle('clean', imagesDone && fanartDone && (clean.length >= 2 || mazeImagesDone), imagesFailed || fanartFailed || mazeImagesFailed)
  return { poster, banner, logo: logos[0] ?? '', logos: logos.slice(0, 6), clean, covered, failed }
}

/** Running lookups, one chain per show: a second kind asked for meanwhile waits for it, and may find itself answered. */
const lookups = new Map<number, Promise<Fallback>>()

/** How long a found picture's address is kept before the sources are asked again: artwork rarely changes. */
const FOUND_KEEP = 30 * 86400
/** How long "none found" for the kind asked for is kept: new shows get artwork on TMDB and TVmaze a few days in. */
const MISS_KEEP = 86400
/** How soon a lookup some source failed during is tried again. */
const FAILED_RETRY = 3600

const hasKind = (f: Fallback, kind: FallbackKind) => kind === 'logo' ? f.logos.length > 0 || !!f.logo : kind === 'clean' ? f.clean.length > 0 : !!f[kind]
/** When each kind was last looked up (unix seconds), and when one a source failed for is to be tried again. */
type KindTimes = Partial<Record<FallbackKind, { at: number; retry: number | null }>>

/** The kept record for a show, and when each kind of it was looked up (a row from before kinds were kept: its one time). */
function readFallback(seriesId: number): { kept: Fallback | null; times: KindTimes } {
  const have = db.prepare('SELECT poster, banner, logo, logos, clean, fetched_at, retry_at, kinds FROM art_fallback WHERE series_id = ?').get(seriesId) as any
  if (!have) return { kept: null, times: {} }
  const list = (x: string | null) => { try { const v = JSON.parse(x ?? '[]'); return Array.isArray(v) ? v.filter((u) => typeof u === 'string') : [] } catch { return [] } }
  const kept: Fallback = { poster: have.poster, banner: have.banner, logo: have.logo, logos: list(have.logos), clean: list(have.clean) }
  let times: KindTimes = {}
  try { if (have.kinds) times = JSON.parse(have.kinds) ?? {} } catch { /* read again */ }
  if (!have.kinds) for (const k of KINDS) {
    // A row from before every logo source was asked (logos is NULL) has its logo read again.
    if (k === 'logo' && have.logos === null) continue
    times[k] = { at: have.fetched_at, retry: have.retry_at ?? null }
  }
  return { kept, times }
}

function isFresh(kept: Fallback | null, times: KindTimes, kind: FallbackKind) {
  const t = times[kind]
  return !!kept && !!t && (t.retry == null || t.retry > now()) && t.at > now() - (hasKind(kept, kind) ? FOUND_KEEP : MISS_KEEP)
}

/**
 * Write what a lookup settled into the record, kind by kind, leaving the kinds it did not ask about as they were. A kind a
 * source failed for keeps what it had where the lookup found nothing, and is tried again within the hour.
 */
function storeFallback(seriesId: number, r: Looked): Fallback {
  const { kept, times } = readFallback(seriesId) // read again: another kind's lookup may have written meanwhile
  const out: Fallback = kept ? { ...kept } : { poster: null, banner: null, logo: null, logos: [], clean: [] }
  const t = now()
  for (const k of r.covered) {
    const keep = r.failed.has(k) && kept
    if (k === 'poster') out.poster = r.poster || (keep ? kept.poster : null)
    if (k === 'banner') out.banner = r.banner || (keep ? kept.banner : null)
    if (k === 'logo') { out.logos = r.logos.length ? r.logos : keep ? kept.logos : []; out.logo = r.logo || (keep ? kept.logo : '') }
    if (k === 'clean') out.clean = r.clean.length ? r.clean : keep ? kept.clean : []
    times[k] = { at: t, retry: r.failed.has(k) ? t + FAILED_RETRY : null }
  }
  const retries = KINDS.map((k) => times[k]?.retry).filter((x): x is number => x != null)
  db.prepare('INSERT OR REPLACE INTO art_fallback (series_id, poster, banner, fetched_at, logo, logos, clean, retry_at, kinds) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(seriesId, out.poster, out.banner, t, out.logo, JSON.stringify(out.logos), JSON.stringify(out.clean), retries.length ? Math.min(...retries) : null, JSON.stringify(times))
  return out
}

/**
 * The backup artwork for a show, looked up when what is kept is stale for the kind asked for -- and then from only the
 * sources that kind needs (see lookupFallback): a kind that was found is kept for a month, a kind that was not is asked
 * again daily. A lookup during an outage keeps what it could not re-check, and is tried again within the hour.
 */
async function fallbackFor(seriesId: number, kind: FallbackKind): Promise<Fallback> {
  const now0 = readFallback(seriesId)
  if (isFresh(now0.kept, now0.times, kind)) return now0.kept!
  const p: Promise<Fallback> = (lookups.get(seriesId) ?? Promise.resolve(null)).catch(() => null).then(async () => {
    const { kept, times } = readFallback(seriesId)
    if (isFresh(kept, times, kind)) return kept! // a lookup this one waited for answered it
    return storeFallback(seriesId, await lookupFallback(seriesId, kind))
  })
  lookups.set(seriesId, p)
  const clear = () => { if (lookups.get(seriesId) === p) lookups.delete(seriesId) }
  p.then(clear, clear)
  return p
}

const btnUrl = (seriesId: number, kind: 'poster' | 'banner'): string | null => {
  const col = kind === 'poster' ? 'series_poster' : 'series_banner'
  const r = db.prepare(`SELECT ${col} AS u FROM releases WHERE series_id = ? AND ${col} IS NOT NULL AND ${col} != '' ORDER BY fetched_at DESC LIMIT 1`).get(seriesId) as { u: string } | undefined
  return r?.u ?? null
}

/** The trailer's YouTube id, from BTN's own field or the details lookup. */
function trailerIdFor(seriesId: number): string | null {
  const r = db.prepare('SELECT MAX(youtube_trailer) AS u FROM releases WHERE series_id = ?').get(seriesId) as { u: string | null } | undefined
  const d = getDetails(seriesId)
  return d ? d.trailers[0] ?? null : youtubeId(r?.u) // the checked trailer once looked up: BTN's own link may be private or another show's
}

/** Where to try getting this picture from, best first. Later entries are only looked up when the earlier ones fail. */
async function* sources(seriesId: number, kind: Exclude<ArtKind, 'still'>): AsyncGenerator<string> {
  if (kind === 'trailer') {
    const id = trailerIdFor(seriesId)
    if (id) { yield `${config.art.youtubeImages}/${id}/maxresdefault.jpg`; yield `${config.art.youtubeImages}/${id}/hqdefault.jpg` }
    return
  }
  // Each logo found, best first: one that will not download (or is not a picture) gives way to the next.
  if (kind === 'logo') { const fb = await fallbackFor(seriesId, 'logo').catch(() => null); for (const u of fb?.logos?.length ? fb.logos : fb?.logo ? [fb.logo] : []) yield u; return }
  // The screensaver's picture: only one with no writing on it (the show's name is set over it, in its own logo). A show
  // with none has no answer here and the screensaver passes it by: its usual wide picture often has the title printed on it.
  if (kind === 'clean') {
    const fb = await fallbackFor(seriesId, 'clean').catch(() => null)
    for (const u of fb?.clean ?? []) yield u
    return
  }
  const own = btnUrl(seriesId, kind)
  if (own) yield own
  const fb = await fallbackFor(seriesId, kind).catch(() => null)
  if (fb?.[kind] && fb[kind] !== own) yield fb[kind]!
  // A show with no banner anywhere still gets a wide picture: its poster, via the page's blurred-poster backdrop (client side).
}

async function fetchCached(url: string, seriesId: number, kind: ArtKind) {
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 32)
  const hit = db.prepare('SELECT content_type, used_at FROM art_cache WHERE url_hash = ?').get(hash) as { content_type: string; used_at: number | null } | undefined
  if (hit) {
    const path = join(dir, `${hash}.${EXT[hit.content_type]}`)
    if (existsSync(path)) {
      // Noted at most once a day: what pruneArtCache goes by.
      if ((hit.used_at ?? 0) < now() - 86400) db.prepare('UPDATE art_cache SET used_at = ? WHERE url_hash = ?').run(now(), hash)
      return { path, type: hit.content_type }
    }
  }
  if ((failed.get(hash) ?? 0) > Date.now() - 30 * 60_000) return null
  let p = inflight.get(hash)
  if (!p) {
    p = limited(async () => {
      try {
        const buf = await download(url)
        const type = sniffImage(buf)
        if (!type) throw new Error('not a supported image')
        const path = join(dir, `${hash}.${EXT[type]}`)
        await writeFile(path + '.tmp', buf)
        await rename(path + '.tmp', path)
        db.prepare('INSERT OR REPLACE INTO art_cache (url_hash, content_type, fetched_at, used_at) VALUES (?,?,?,?)').run(hash, type, now(), now())
        return { path, type }
      } catch (e: any) {
        console.warn(`[art] ${kind} for series ${seriesId} failed: ${e.message}`)
        failed.set(hash, Date.now())
        return null
      }
    }).finally(() => inflight.delete(hash))
    inflight.set(hash, p)
  }
  return p
}

/** How wide an episode's picture is served: a tile, a few hundred pixels across even on a television. */
export const STILL_WIDTH = 640

/**
 * An episode's still image (a frame from the episode), cached like the other artwork, and cut down to STILL_WIDTH: TVmaze's
 * stills are kept at their original size (often 1920 wide), and a season's page of tiles was about 10 MB on a phone.
 */
export async function getStill(seriesId: number, season: number, episode: number) {
  const r = db.prepare('SELECT still FROM episode_info WHERE series_id = ? AND season = ? AND episode = ?').get(seriesId, season, episode) as { still: string | null } | undefined
  const got = r?.still ? await fetchCached(r.still, seriesId, 'still') : null
  const own = got ? await shrink(got, STILL_WIDTH) : null
  // No picture of its own for this episode (or it would not download): the show's wide artwork stands in, so the tile is never blank.
  return own ?? (await getArt(seriesId, 'banner')) ?? (await getArt(seriesId, 'poster'))
}

/** An actor's photo (TMDB's, from the show's cast list), cached like the other artwork. Null when the cast member has none. */
export async function getCastPhoto(seriesId: number, index: number) {
  const url = getDetails(seriesId)?.cast[index]?.photo
  return url ? fetchCached(url, seriesId, 'still') : null
}

/** The pixel size of a JPEG, PNG or WebP file, read from its header. Null when the header is not understood. */
function pixelSize(buf: Buffer): { w: number; h: number } | null {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
  if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const kind = buf.toString('ascii', 12, 16)
    if (kind === 'VP8X') return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) }
    if (kind === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff }
    if (kind === 'VP8L') { const b = buf.readUInt32LE(21); return { w: 1 + (b & 0x3fff), h: 1 + ((b >> 14) & 0x3fff) } }
    return null
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue }
      const marker = buf[i + 1]
      const len = buf.readUInt16BE(i + 2)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) }
      i += 2 + len
    }
  }
  return null
}

/** Sizes already measured, by file path, so a request does not re-read the same file. */
const sizes = new Map<string, { w: number; h: number } | null>()

/**
 * Whether a picture is wide and sharp enough to be a show's backdrop. TheTVDB's "banner" art for most shows
 * is a 758x140 logo strip, which stretched across the page is the blur, so anything that thin, or under 900px
 * wide, is skipped in favour of the next source (TMDB's backdrop, then the poster the page blurs).
 */
async function sizeOf(path: string) {
  let s = sizes.get(path)
  if (s === undefined) {
    try { s = pixelSize(await readFile(path)) } catch { s = null }
    sizes.set(path, s)
  }
  return s
}

async function usableAsBackdrop(path: string): Promise<boolean> {
  const s = await sizeOf(path)
  return !s || (s.w >= 900 && s.w / s.h >= 1.5)
}

/**
 * YouTube answers a missing thumbnail with a grey 120x90 placeholder (a play button on grey) instead of an error, and
 * the fallback sizes are always at least 480 wide, so anything narrower is that placeholder. Better no picture --
 * the page's own gradient -- than that one stretched across the trailer card.
 */
async function usableAsTrailerThumb(path: string): Promise<boolean> {
  const s = await sizeOf(path)
  return !s || s.w >= 400
}

/** Cached artwork for a series, downloading it on first use and trying the backup sources when one fails. Null when there is none. */
export async function getArt(seriesId: number, kind: Exclude<ArtKind, 'still'>) {
  for await (const url of sources(seriesId, kind)) {
    const got = await fetchCached(url, seriesId, kind)
    if (!got) continue
    if ((kind === 'banner' || kind === 'clean') && !(await usableAsBackdrop(got.path))) continue
    if (kind === 'trailer' && !(await usableAsTrailerThumb(got.path))) continue
    return got
  }
  return null
}

/** SQL fragment: local artwork path instead of BTN's URL (which never reaches the browser). Always present: the server finds a backup, and the page copes with a 404. */
export const artPathSql = (_col: 'series_poster' | 'series_banner', alias: string, kind: 'poster' | 'banner') =>
  `'/api/art/' || series_id || '/${kind}' AS ${alias}`

/** Widths a poster may be asked for in, so the cache holds a few known sizes rather than one per request. */
/** 342: a television's tile, and a tile on a computer or a 2x phone; 500: a tile on a 3x phone (134px wide). */
export const POSTER_WIDTHS = [342, 500] as const
/** A banner cut down for a television's Continue Watching cards (a few hundred pixels wide on screen; the original is 1280). */
export const BANNER_WIDTHS = [640] as const
const shrinking = new Map<string, Promise<string | null>>()
const unshrinkable = new Set<string>() // ffmpeg could not read it: the original is served, without trying again

/**
 * A show's poster no wider than `w` pixels, as a JPEG cut once with ffmpeg and kept beside the original. A television's
 * home screen holds a hundred posters, and decoding each at its full 780px (or a TVmaze original, often larger) is
 * hundreds of megabytes of picture memory on a set that has little to spare, for tiles a third of that size on screen.
 * Falls back to the original when it is already small enough or ffmpeg cannot read it.
 */
export async function getPosterThumb(seriesId: number, w: number, kind: 'poster' | 'banner' = 'poster') {
  const art = await getArt(seriesId, kind)
  return art ? shrink(art, w) : null
}

/** How long ffmpeg may take over one picture. */
const CUT_TIMEOUT_MS = 20_000

/**
 * A cached picture no wider than `w` pixels, as a JPEG cut once with ffmpeg and kept beside the original; the original
 * when it is already small enough or ffmpeg cannot read it. ffmpeg has its own two slots and twenty seconds: it shared the
 * four download slots with no time limit, so four malformed pictures that stalled it stopped all artwork. A failed cut
 * leaves no .tmp file behind.
 */
async function shrink(art: { path: string; type: string }, w: number): Promise<{ path: string; type: string }> {
  const size = await sizeOf(art.path)
  if (size && size.w <= w) return art
  const out = art.path.replace(/\.[a-z]+$/, `.w${w}.jpg`)
  if (existsSync(out)) return { path: out, type: 'image/jpeg' }
  if (unshrinkable.has(out)) return art
  let p = shrinking.get(out)
  if (!p) {
    p = cutting(() => new Promise<string | null>((done) => {
      const tmp = out + '.tmp'
      const fail = () => { void rm(tmp, { force: true }).catch(() => {}); done(null) }
      const proc = spawn('ffmpeg', ['-v', 'error', '-i', art.path, '-frames:v', '1', '-vf', `scale=${w}:-2`, '-q:v', '4', '-f', 'mjpeg', '-y', tmp], { stdio: 'ignore' })
      const timer = setTimeout(() => proc.kill('SIGKILL'), CUT_TIMEOUT_MS)
      proc.on('error', () => { clearTimeout(timer); fail() })
      proc.on('close', (code) => { clearTimeout(timer); if (code === 0) rename(tmp, out).then(() => done(out), fail); else fail() })
    })).finally(() => shrinking.delete(out))
    shrinking.set(out, p)
  }
  const got = await p
  if (!got) unshrinkable.add(out)
  return got ? { path: got, type: 'image/jpeg' } : art
}

/** How long a cached picture nothing has asked for is kept. */
const ART_KEEP_DAYS = 60

/**
 * Remove cached artwork nothing has served for ART_KEEP_DAYS, with its cut-down copies, and stray files with no record
 * (a .tmp left by a crash, a copy of a picture whose record is gone) once they are a day old. Nothing was ever removed,
 * and the daily refresh downloads TMDB's re-ordered images under new names while the old ones stayed: gigabytes, on a
 * big library, on the torrent disk. Answers how many files went.
 */
export function pruneArtCache(at = now(), keepDays = ART_KEEP_DAYS): number {
  const old = db.prepare('SELECT url_hash FROM art_cache WHERE COALESCE(used_at, fetched_at) < ?').all(at - keepDays * 86400) as { url_hash: string }[]
  const gone = new Set(old.map((r) => r.url_hash))
  const del = db.prepare('DELETE FROM art_cache WHERE url_hash = ?')
  for (const h of gone) del.run(h)
  const known = new Set((db.prepare('SELECT url_hash FROM art_cache').all() as { url_hash: string }[]).map((r) => r.url_hash))
  let removed = 0
  let files: string[] = []
  try { files = readdirSync(dir) } catch { return 0 }
  for (const f of files) {
    const hash = f.split('.')[0]
    const path = join(dir, f)
    let stray = false
    if (!known.has(hash) && !gone.has(hash)) { try { stray = statSync(path).mtimeMs < at * 1000 - 86400_000 } catch { continue } }
    if (!gone.has(hash) && !stray) continue
    try { rmSync(path, { force: true }); removed++ } catch { /* in use: next time */ }
    sizes.delete(path); unshrinkable.delete(path)
  }
  if (removed) console.log(`[art] removed ${removed} cached pictures nothing has asked for in ${keepDays} days`)
  return removed
}
// Ten minutes after start, then daily.
setTimeout(() => { try { pruneArtCache() } catch (e: any) { console.warn(`[art] prune failed: ${e.message}`) } }, 10 * 60_000).unref()
setInterval(() => { try { pruneArtCache() } catch (e: any) { console.warn(`[art] prune failed: ${e.message}`) } }, 86400_000).unref()
