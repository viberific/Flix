import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { serveShellCompressed, shellFiles, SHELL_URLS } from './shellzip.ts'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cpus, freemem, loadavg, totalmem, uptime } from 'node:os'
import { config } from './config.ts'
import { db, now } from './db.ts'
import { searchScore } from './search.ts'
import { createInvite, createUser, pinOk, setPin, hashPassword, login, logout, newSession, redeemInvite, requireAdmin, requireUser, sessionUser, checkOwnPassword, writeOwnPassword, setSessionCookie, tvToken, userCount, userFor, userForTvToken, renameUser, setAvatar, setPrefs, isChild, hasPassword, checkName, checkAvatar, checkPrefs } from './auth.ts'
import { RATINGS, canView, canViewSeries, cleanAllowed, getRating, parseAllowed, queueRating, prioritizeRatings, ratingsStatus, refreshRatings, startRatingSweeper } from './ratings.ts'
import { qb } from './qb.ts'
import { queueSync, searchBtn, startCrawler, syncLatest, syncSeries } from './catalog.ts'
import { IpNotAuthorizedError, RateLimitError, btnCall } from './btn/client.ts'
import { btnKeyStatus, clearQb, omdbKeyStatus, openSubtitlesKeyStatus, qbStatus, setBtnApiKey, setOmdbApiKey, setOpenSubtitlesApiKey, setQb, setPace, setTmdbApiKey, setTranscodeHardware, setTranscodeMode, setTranscodeProfile, setTvmazeUrl, paceStatus, tmdbKeyStatus, transcodeStatus } from './settings.ts'
import { tvmazeGet, tvmazeStatus } from './tvmaze.ts'
import { encoderInfo, encoderStatus, gpuPresent } from './encode.ts'
import { bufferStatus, fileInfo, readRange, startPlayback } from './streaming.ts'
import { enableNextFile, forceNextFile, nextFileNoRoom } from './ahead.ts'
import { recoverPace, setWatching, tick as paceTick } from './pace.ts'
import { manualOffset, needsMeasure, offsetAsk, setManualOffset, shiftFor, shiftVtt, startSync, syncRow } from './subsync.ts'
import { anyFileDone, episodeOnBox, fileWasDone, trimmedPackWhole, wantedBytes, withFileProgress } from './wanted.ts'
import { bestOnlineSubVtt, findOnlineSubs, forgetOnlineSubs } from './onlinesubs.ts'
import { knownDuration, SUBFILE, audioDirect, beginPlayback, bestEnglishSub, directPlay, dropHls, evictHls, fileSubtitleVtt, guessSubLang, hlsSummary, probe, releaseHls, subtitleVtt } from './transcode.ts'
import { offlineCopy, offlineReadyPath, startOfflineSweeper } from './offline.ts'
import { noteStall, prebuildHead, startPrebuild } from './prebuild.ts'
import { copyPictureFor, ensureHls, hlsBuild, hlsLateness, jobDir, keyframes, notePlayOpen, QUALITIES, qualityOf, subtitleCachePath, touchHls, vodPlaylist, vodSegment, warming } from './transcode.ts'
import { spriteMeta, spritePath, startSpriteSweeper } from './sprites.ts'
import { startExtrasPlanner } from './extras.ts'
import { creditsAt as blackCredits } from './credits.ts'
import { segmentsFor } from './segments.ts'
import { introDbFor, lookupIntroDb } from './introdb.ts'
import { parseEpisodeTag } from './btn/parse.ts'
import { artPathSql, getArt, getCastPhoto, getPosterThumb, getStill, POSTER_WIDTHS, BANNER_WIDTHS } from './art.ts'
import { episodeInfoFor, queueEpisodeInfo } from './episodeinfo.ts'
import { buildEpisodes, continueWatching, currentEpisode, episodeOfFile } from './episodes.ts'
import { catalogChanged, listable, releasesChangedSince, releasesVersion, seasonsOf, unsyncedCount } from './seasons.ts'
import { unavailableSeries } from './candidates.ts'
import { hiddenList, hiddenSeries, hiddenShows, hideSeries, unhideSeries } from './hidden.ts'
import { discoverGenres, inDiscoverGenre } from './genres.ts'
import { ensurePackFiles } from './packs.ts'
import { diskInfo, freeFloor, GIB, health, lastBackup, startBackups } from './health.ts'
import { ROW_SIZE, curateHome } from './home.ts'
import { finishedShows, returningShows } from './finished.ts'
import { fullInDays, storageHistory } from './storage.ts'
import { autoFetch, autoNext, fetchNextNow, nextEpisodeNoRoom, NEXT_EPISODE_AT, startAutoDownloads } from './autodl.ts'
import { ensureNet, isBrowsableService, isHiddenService, netInfo, startNetworkCrawler } from './networks.ts'
import { tasteOf, tasteSort } from './taste.ts'
import { diag, diagAll, diagCounts, diagFiles, diagTail, errInfo, redact } from './diag.ts'
import { holdersOf, keepFor, leavingSoonFor, letGoFor, pendingViewers, recheckMissingFiles, relocateDownloads, removalBlocked, removeDownload, seedingDone, startSweeper, unsettled, whyKept } from './retention.ts'
import { trimPlan, trimPack } from './packtrim.ts'
import { episodeLabel, groupDeletePlan, groupFinished, seedNote, type GroupRow } from './seeding-groups.ts'
import { qb as engine } from './qb.ts'
import { detailsPending, getDetails, queueDetails, warmDetails } from './details.ts'
import { directTrailer, downloadTrailer, keepTrailer, keptTrailer, trailerBytes, trailerHead, ytDlp } from './ytdirect.ts'
import { Readable } from 'node:stream'
import { factsFor } from './facts.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** This build's version, from package.json, so every log line from a run can be tied to the code that wrote it. */
const APP_VERSION = (() => { try { return String(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version) } catch { return 'unknown' } })()
/**
 * A request as Fastify's own log writes it: the same fields as its default, with the address passed through redact(). The
 * default wrote every address whole, so the internal ffmpeg key (?k=) and a TV's signed token ended up in the Umbrel app log.
 */
export const logReq = (req: any) => ({ method: req.method, url: redact(req.url), host: req.host, remoteAddress: req.ip, remotePort: req.socket?.remotePort })
export const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info', serializers: { req: logReq } } })

app.setErrorHandler((err: any, req: any, reply) => {
  const status = err instanceof RateLimitError ? 429 : err instanceof IpNotAuthorizedError ? 403 : err.statusCode ?? 500
  if (status >= 500) app.log.error(err)
  // Into Flix's own log as well, with where it was thrown: the request log alone said a 500 happened, not why.
  req.flixErr = { ...errInfo(err), status }
  // Out of room says so, and how much was wanted, so the page can offer to make room rather than only report it.
  reply.code(status).send({ error: err.message, ...(err.space ? { space: true, need: Number(err.need) || 0 } : {}), ...(err.arriving ? { arriving: true } : {}) })
})

/*
 * Every request that went wrong, and every one that was slow, in Flix's own log: method, path (tokens taken out), status,
 * how long it took, who asked, and what the answer said. Explicit error answers (`reply.code(503).send(...)`) never reach
 * the error handler, so their text is caught on the way out (onSend) and written with the rest (onResponse).
 */
const QUIET_4XX = new Set([401])
const LONG_BY_DESIGN = /\/(raw|offline\/file)(\?|$)|\/api\/(events|art)\//
/** What a page waits on before it can be drawn: these are written down from 1.5 s, since a page that takes that long is felt. */
const PAGE_API = /^\/api\/(me|home|continue|leaving|series\/\d+|genre\/[^/?]+)(\?|$)/
app.addHook('onSend', async (req: any, reply, payload) => {
  // The origin, and only the origin, goes out with requests to other sites: YouTube's embedded player refuses to play
  // (error 153) when no Referer arrives, and a proxy in front of Flix (Umbrel's) may otherwise set a stricter policy.
  if (!reply.getHeader('referrer-policy')) reply.header('referrer-policy', 'strict-origin-when-cross-origin')
  if (reply.statusCode >= 400 && typeof payload === 'string' && payload.length < 2000) req.flixBody = payload
  return payload
})
app.addHook('onResponse', async (req: any, reply) => {
  const url = String(req.url ?? '')
  if (!url.startsWith('/api/') || url.startsWith('/api/diag/')) return
  const status = reply.statusCode, ms = Math.round(reply.elapsedTime ?? 0)
  const base = { method: req.method, path: redact(url).slice(0, 200), status, ms, user: req.user?.id ?? null }
  let said: string | undefined
  try { said = req.flixBody ? String(JSON.parse(req.flixBody).error ?? req.flixBody) : undefined } catch { said = req.flixBody }
  if (status >= 500) diag('http', 'request failed', { ...base, said: said ? redact(said).slice(0, 300) : undefined, ...(req.flixErr ?? {}) }, 'error')
  else if (status >= 400 && !QUIET_4XX.has(status)) diag('http', 'request refused', { ...base, said: said ? redact(said).slice(0, 300) : undefined, ...(req.flixErr ? { stack: req.flixErr.stack } : {}) }, 'warn')
  else if (ms > 8000 && !LONG_BY_DESIGN.test(url)) diag('http', 'slow request', base, 'warn')
  else if (ms > 1500 && req.method === 'GET' && PAGE_API.test(url)) diag('http', 'slow page', base, 'info')
})

// A crash is written down before the process goes (the monitor does not change what happens next), and so is a promise
// nobody caught and a warning Node raised.
process.on('uncaughtExceptionMonitor', (e, origin) => diag('server', 'crashed', { origin, ...errInfo(e, 10) }, 'error'))
process.on('warning', (w) => diag('server', 'node warning', errInfo(w, 3), 'warn'))

/** True for a host that only exists on the home network: a private IPv4 literal, an mDNS .local name, whatever
 *  LAN_URL names, or a name listed in LAN_HOSTS. Those are served directly even when PUBLIC_URL is set, so a TV
 *  that cannot install Tailscale reaches Flix by its LAN address. A tailnet address (100.64/10) is not one of
 *  these: it still goes to the one address. */
function isLanHost(name: string): boolean {
  if (config.lanHosts.includes(name) || name.endsWith('.local')) return true
  try {
    if (config.lanUrl && new URL(config.lanUrl).hostname.toLowerCase() === name) return true
  } catch { /* an unparseable LAN_URL is ignored, as it is in health.ts */ }
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(name)
  if (!m) return false
  const a = Number(m[1]); const b = Number(m[2])
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
}

// ---- one address ------------------------------------------------------------
// Umbrel puts its own HTTPS in front of Flix's plain-HTTP port 8096, and that
// certificate is only issued for umbrel.local — so https://<tailnet-name>:8096 can
// never validate and a phone that guesses https first shows a certificate warning.
// Tailscale Serve on :9443 holds a real certificate for the name and proxies here.
// With PUBLIC_URL set, every other address is sent there; with it unset (the
// default) every address serves Flix exactly as before.
if (config.publicUrl) {
  const canonical = new URL(config.publicUrl)
  // The exact Host values that are already the one address (https on the default port
  // arrives without it).
  const ok = new Set([canonical.host])
  if (!canonical.port || canonical.port === '443') ok.add(canonical.hostname)
  app.addHook('onRequest', async (req, reply) => {
    const host = String(req.headers.host ?? '').toLowerCase()
    // Already on the good address — the loop is broken here. Same name on port 8096
    // is not: that is Umbrel's proxy with its umbrel.local certificate.
    if (ok.has(host)) return
    const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
    // Loopback (also what the Tailscale proxy dials if it ever stops forwarding the
    // original Host) and Docker service names, which have no dot
    // (blofstedt-flix_app_1, app), keep working.
    if (name === 'localhost' || name === '[::1]' || name.startsWith('127.') || !name.includes('.')) return
    // The home network: http://10.0.0.247:8096 and http://umbrel.local:8096 serve Flix themselves, so the TV
    // needs no Tailscale. Tailscale keeps working exactly as before: its name and its 100.x address still redirect here.
    if (isLanHost(name)) return
    // A TV fetches the media itself and cannot resolve the tailnet name, so the signed stream links
    // are served on whatever address the device used. They carry an unguessable token in the path, never a cookie.
    if (req.url.startsWith('/api/tv/')) return
    // 307 so a POST keeps its method and body; only a stale cached shell sends one here.
    // Never 308: that is permanently cacheable, and a WebView that pinned one keeps replaying it without ever
    // reaching Flix -- which is exactly how a TV came to fail on its LAN address long after the redirect was gone.
    return reply.code(307).header('cache-control', 'no-store').redirect(config.publicUrl + req.url, 307)
  })
}

// The app's own files go out brotli/gzip-compressed when the device takes it (see shellzip.ts); anything else, as before.
serveShellCompressed(app, shellFiles(root), SHELL_URLS)
await app.register(fastifyStatic, { root: join(root, 'public') })
await app.register(fastifyStatic, { root: join(root, 'node_modules/hls.js/dist'), prefix: '/vendor/', decorateReply: false })

// ---- auth -----------------------------------------------------------------
app.get('/api/me', async (req) => {
  const u = userFor(req)
  // Where this server answers. The home-network address is what a TV uses when it cannot install Tailscale, and the
  // tailnet one is the trustworthily-certificated address; both are shown under Settings so nobody has to guess.
  const addresses = { lan: config.lanUrl || null, tailnet: config.publicUrl || null }
  return { user: u ? { ...u, hasPassword: hasPassword(u.id) } : u, needsSetup: userCount() === 0, addresses }
})

/** A person changing their own account: the name shown, their picture, their password. */
app.patch('/api/me', { preHandler: requireUser }, async (req, reply) => {
  const me = req.user!
  const b = (req.body ?? {}) as any
  let out = me
  // Every field is checked before anything is written. A new password signs every session out, so changing it together with a
  // name that was then refused used to leave this browser signed out with nothing changed but the password.
  const prefs = b.prefs && typeof b.prefs === 'object' ? b.prefs : {}
  if (b.newPassword !== undefined) await checkOwnPassword(me.id, String(b.currentPassword ?? ''), String(b.newPassword))
  if (b.prefs !== undefined) checkPrefs(prefs)
  if (b.avatar !== undefined) checkAvatar(b.avatar === null || b.avatar === '' ? null : String(b.avatar))
  if (b.name !== undefined) checkName(me.id, String(b.name))
  if (b.newPassword !== undefined) writeOwnPassword(me.id, String(b.newPassword))
  if (b.prefs !== undefined) out = setPrefs(me.id, prefs)
  if (b.avatar !== undefined) out = setAvatar(me.id, b.avatar === null || b.avatar === '' ? null : String(b.avatar))
  if (b.name !== undefined) out = renameUser(me.id, String(b.name))
  // A new password signs every device out, this one included -- so give this browser a fresh session and keep them here.
  if (b.newPassword !== undefined) setSessionCookie(reply, newSession(me.id))
  return { user: out }
})

app.post('/api/login', async (req, reply) => {
  const { name, password, pin } = (req.body ?? {}) as any
  // The socket's address, not a forwarded one (see fromLoopback): behind Umbrel's proxy every attempt shares that address,
  // which is why the per-address limit is the looser one and the per-name limit does most of the work.
  const r = await login(String(name ?? ''), String(password || pin || ''), String(req.socket.remoteAddress ?? ''))
  if ('refused' in r) {
    if (r.refused === 'locked') return reply.code(429).send({ error: 'Too many wrong tries. Wait a few minutes.' })
    if (r.refused === 'pin') return reply.code(401).send({ error: 'This profile has a PIN. Type it in the password box.', pin: true })
    return reply.code(401).send({ error: 'Wrong username or password' })
  }
  setSessionCookie(reply, r.token)
  return { user: userFor({ headers: { cookie: `flix_session=${r.token}` } } as any) }
})
/** A second session for this person, kept by the browser so "Who's watching?" can switch back to them without a password. */
app.post('/api/device-token', { preHandler: requireUser }, async (req) => ({ token: newSession(req.user!.id) }))
app.post('/api/switch', async (req, reply) => {
  const token = String((req.body as any)?.token ?? '')
  const uid = sessionUser(token)
  if (!uid) return reply.code(401).send({ error: 'That profile needs to sign in again' })
  if (userFor(req)?.id !== uid) { // moving between profiles; a PIN guards the one being opened
    const ok = await pinOk(uid, (req.body as any)?.pin)
    if (ok === 'locked') return reply.code(429).send({ error: 'Too many wrong tries. Wait a few minutes.', pin: true })
    if (!ok) return reply.code(403).send({ error: (req.body as any)?.pin ? 'Wrong PIN' : 'PIN needed', pin: true })
  }
  setSessionCookie(reply, token)
  return { user: userFor({ headers: { cookie: `flix_session=${token}` } } as any) }
})
/** Open a sign-in link from the admin: signs this device in as that person, once. */
app.post('/api/join', async (req, reply) => {
  const r = redeemInvite(String((req.body as any)?.token ?? ''))
  if (!r) return reply.code(410).send({ error: 'This sign-in link has already been used or has expired. Ask for a new one.' })
  setSessionCookie(reply, r.session)
  return { user: userFor({ headers: { cookie: `flix_session=${r.session}` } } as any), token: r.session }
})
app.post('/api/logout', async (req, reply) => { logout(req); setSessionCookie(reply, null); return { ok: true } })

app.post('/api/signup', async (req, reply) => {
  // Public signup exists only to create the very first account (the admin). Everyone else is added by an admin.
  if (userCount() > 0) return reply.code(403).send({ error: 'Accounts are created by the admin. Ask them to add you.' })
  const b = (req.body ?? {}) as any
  const name = String(b.name ?? ''), password = String(b.password ?? '')
  setSessionCookie(reply, newSession(createUser(name, password, true).id))
  return { ok: true }
})

// ---- catalog ----------------------------------------------------------------
const auth = { preHandler: requireUser }
const seriesCols = `series_id AS id, series AS name, ${artPathSql('series_poster', 'poster', 'poster')}, ${artPathSql('series_banner', 'banner', 'banner')},
  COUNT(*) AS releases, MAX(time) AS latest`

/**
 * Every show once, newest upload first, with its genres: the home screen's starting point. Grouping every release row is
 * a scan of the whole table (~4 KB a row, about half a gigabyte on the box), and Home used to run it on every load, so
 * it is kept until a release row is written (releasesVersion), and then only the shows written are read again. Ratings are not part of it: they change on their own as
 * lookups finish, and are joined from the small series_meta table on every call (homeRows).
 */
let showsCache: { v: number; rows: any[] } | null = null
export function allShows(): any[] {
  const v = releasesVersion()
  if (showsCache?.v === v) return showsCache.rows
  const read = (ids: number[]) => db.prepare(`SELECT ${seriesCols}, MAX(genres) AS genres FROM releases${ids.length ? ` WHERE series_id IN (${ids.map(() => '?').join(',')})` : ''}
    GROUP BY series_id ORDER BY latest DESC, series_id`).all(...ids) as any[]
  const only = showsCache ? releasesChangedSince(showsCache.v) : null
  let rows: any[]
  if (!only) rows = read([])
  else if (!only.size) rows = showsCache!.rows
  else rows = showsCache!.rows.filter((r) => !only.has(r.id)).concat(read([...only])).sort((a, b) => (b.latest ?? -1) - (a.latest ?? -1) || (a.id ?? -1) - (b.id ?? -1))
  showsCache = { v, rows }
  return rows
}
/** allShows() with each show's rating and score, keeping only the ratings this viewer may see (ratingClause, in this process). */
function homeRows(u: Parameters<typeof canView>[0]): any[] {
  const meta = new Map((db.prepare('SELECT series_id, rating, imdb_score FROM series_meta').all() as any[]).map((m) => [m.series_id, m]))
  const out: any[] = []
  for (const r of allShows()) {
    const m = meta.get(r.id)
    const rating = m?.rating ?? 'Unrated'
    if (canView(u, rating)) out.push({ ...r, rating, score: m?.imdb_score ?? null })
  }
  return out
}
/**
 * The most peers BTN last reported on any live, seeded release of each show, counting only reports from the last week:
 * what the Queue's suggestions lead with. Another scan of every release row, so it is kept until a release row is
 * written, and for a minute at most so the week's window moves on.
 */
let peersCache: { v: number; at: number; map: Map<number, number> } | null = null
export function peersByShow(): Map<number, number> {
  const v = releasesVersion()
  if (peersCache?.v !== v || peersCache.at < Date.now() - 60_000)
    peersCache = { v, at: Date.now(), map: new Map((db.prepare(`SELECT series_id AS id, MAX(leechers) AS n FROM releases WHERE leechers > 0 AND COALESCE(seeders, 0) > 0 AND fetched_at > ? AND dead_at IS NULL GROUP BY series_id`).all(now() - 7 * 86400) as { id: number; n: number }[]).map((r) => [r.id, r.n])) }
  return peersCache.map
}

const notFound = (m = 'Series not found') => Object.assign(new Error(m), { statusCode: 404 })

/** Only shows whose first season is complete are listed; see seasons.ts. */
// A show with nothing that plays without converting is not listed while Flix is set never to convert the picture: a poster
// leading to a dead end is worse than no poster (unplayableSeries). And a show the admin deleted on purpose is hidden
// whatever its catalog says, until something new turns up in it. See hidden.ts, where the two sets are merged and cached.
const hidden = () => hiddenShows()
const isListed = (r: { id: number }) => listable().has(r.id) && !hidden().has(r.id)

/** Read a show's whole catalog from BTN if we have not yet (a show is not listed until then). Failures just leave it unlisted. */
const ensureSynced = (id: number) => syncSeries(id).then(() => ensureNet(id)).catch((e) => { if (!(e instanceof RateLimitError)) app.log.warn(`series sync failed: ${e.message}`) })

const btnSearched = new Map<string, number>()
/**
 * Every show's name, for search to match against in this process: forgiving matching (typos, initials, words in any order;
 * see search.ts) cannot be a LIKE. A few thousand short strings, read once, and after that only for the shows whose
 * releases have been written since (a BTN search bringing new ones in, say).
 */
let searchNames: { v: number; rows: { id: number; name: string }[] } | null = null
export function searchIndex() {
  const v = releasesVersion()
  if (searchNames?.v === v) return searchNames.rows
  const only = searchNames ? releasesChangedSince(searchNames.v) : null
  const read = (ids: number[]) => db.prepare(`SELECT series_id AS id, MAX(series) AS name FROM releases${ids.length ? ` WHERE series_id IN (${ids.map(() => '?').join(',')})` : ''} GROUP BY series_id`).all(...ids) as { id: number; name: string }[]
  searchNames = { v, rows: !only ? read([]) : only.size ? searchNames!.rows.filter((r) => !only.has(r.id)).concat(read([...only])) : searchNames!.rows }
  return searchNames.rows
}
/** The ids that match a query, best first: at most 400, which is more than the page ever shows. */
function searchIds(q: string) {
  return searchIndex().map((r) => [r.id, searchScore(r.name ?? '', q)] as const).filter((x) => x[1] !== null)
    .sort((a, b) => a[1]! - b[1]!).slice(0, 400).map(([id]) => id)
}

app.get('/api/series', auth, async (req) => {
  const { q, local } = req.query as { q?: string; local?: string }
  // From the cached, rating-filtered home rows (homeRows), like Discover: the grouped SQL this used to run read every release
  // row of every match on each keystroke, and with nothing typed (the TV's search screen opening) the whole table.
  const query = () => {
    const ids = q ? searchIds(q) : null
    if (ids && !ids.length) return []
    const rows = homeRows(req.user)
    if (!ids) return rows
    const want = new Set(ids)
    return rows.filter((r) => want.has(r.id))
  }
  // `local` answers from what Flix already knows, instantly; the page follows up without it to bring in BTN's results.
  // A term searched on BTN in the last few minutes is not asked again.
  const term = q?.trim().toLowerCase() ?? ''
  // Three letters at least: each shorter prefix typed on a remote was its own BTN search.
  if (!local && term.length >= 3 && (btnSearched.get(term) ?? 0) < Date.now() - 300_000) {
    btnSearched.set(term, Date.now())
    if (btnSearched.size > 500) btnSearched.delete(btnSearched.keys().next().value!)
    await searchBtn(q!.trim()).catch((e) => { if (!(e instanceof RateLimitError)) app.log.warn(e.message) })
  }
  // A search only brings back some of a show's releases. Every match not read in full yet (or whose language and season
  // lengths are not known) is queued to be read in the background, best match first, within what is left of the hour's
  // budget above the reserve (see queueSync); the answer never waits on one. It is drawn from what is stored -- BTN's
  // search rows included -- and `checking` says how many of the matches are still being read, for the page to ask again.
  const matched = query()
  let checking = 0
  if (term.length >= 3) {
    const read = db.prepare('SELECT EXISTS(SELECT 1 FROM series_sync WHERE series_id = ?1) AND EXISTS(SELECT 1 FROM series_net WHERE series_id = ?1) AS ok')
    const unsynced = matched.filter((r) => !(read.get(r.id) as any).ok).map((r) => [r.id, searchScore(r.name ?? '', q!) ?? 99] as const)
      .sort((a, b) => a[1] - b[1]).map(([id]) => id)
    checking = unsynced.length
    if (!local && unsynced.length) queueSync(unsynced, (id) => ensureNet(id).catch((e) => { app.log.warn(`series details failed: ${e.message}`) }))
  }
  // Search is a browse surface like Discover: a show on Netflix, Disney+ or Prime Video does not come back here (see
  // isBrowsableService). It opens and plays if it is already in My List or being watched, which is the person's own doing.
  const net = netInfo()
  const rows = matched.filter((r) => isListed(r) && isBrowsableService(net.get(r.id)?.streamer))
    .map((r, i) => [r, q ? searchScore(r.name ?? '', q) ?? 99 : 0, i] as const).sort((x, y) => x[1] - y[1] || x[2] - y[2]).map(([r]) => r).slice(0, 100)
  rows.filter((r) => r.rating === 'Unrated' || r.score == null).forEach((r) => queueRating(r.id))
  return { series: rows, checking }
})

/**
 * The Discover area: the whole library, filtered and paged, instead of the handful of rows the home screen picked.
 *
 * There is no service filter: which service a show is on stopped being a way anybody browses, and the three they watch in
 * their own apps are not listed here at all (isBrowsableService in networks.ts). Genres come from the shows that can be
 * listed, so a pill never leads to an empty grid. The filtering and sorting happen in
 * this process rather than in SQL because the library is a few hundred shows and a show's genres are a JSON list that the
 * rest of the app already parses one way (genresOf); writing a second interpretation in SQL is how the two views would
 * start disagreeing about what counts as a comedy.
 */
app.get('/api/discover', auth, async (req) => {
  const q = req.query as Record<string, string | undefined>
  const sort = q.sort === 'new' || q.sort === 'rating' ? q.sort : 'trending'
  const page = Math.max(0, Math.min(40, Math.trunc(Number(q.page ?? 0)) || 0))
  const per = 60
  // The same list Home starts from, kept until a release is written: this used to group every release row again on each request,
  // and the Home screen's Discover band asks for it every time Home is opened.
  const rows = homeRows(req.user)
  for (const r of rows) r.genres = genresOf(r)
  const net = netInfo()
  // Discover is a browse surface like the home rows, so a poster that opens onto "nothing is available to play" is left
  // out of it: a show every copy of which is dead or unseeded (see unavailableSeries) and one with nothing that plays
  // without converting (see unplayableSeries). The genre pills are built from the same list, so a pill never opens an
  // empty grid.
  const empty = unavailableSeries(), unplayable = hidden()
  // And only what the show page itself would open (listable: read in full from BTN, English, season 1 whole). Discover alone skipped
  // that test -- Home, search and the show page all apply it -- so it offered posters the page then refused with "This show isn't
  // ready yet": shows BTN has only a few uploads of, or whose first season is not all there.
  const browsable = rows.filter((r) => isListed(r) && isBrowsableService(net.get(r.id)?.streamer) && !empty.has(r.id) && !unplayable.has(r.id))
  // A show watched all the way through does not come back here either: this is the same rule the home rows follow.
  // ...unless something new has come out for it since (see returningShows): then it is back, badged.
  const finished = finishedShows(req.user!.id)
  const back = returningShows(req.user!.id, finished)
  for (const id of back.keys()) finished.delete(id)
  const term = String(q.q ?? '').trim().toLowerCase()
  // Trending first when there is trending data; popularity is the fallback, then newest. A show with neither still appears,
  // at the end, rather than being dropped from a page that claims to show the library.
  const heat = (id: number) => { const n = net.get(id); return n?.trending != null ? 1e6 - n.trending : (n?.popularity ?? 0) }
  let list = browsable.filter((r) => !finished.has(r.id) && (!term || String(r.name).toLowerCase().includes(term)))
    .map((r) => back.has(r.id) ? { ...r, hasNew: true } : r)
  if (q.genre) list = list.filter((r) => inDiscoverGenre(r.genres, String(q.genre)))
  list.sort(sort === 'new' ? (a, b) => b.latest - a.latest
    : sort === 'rating' ? (a, b) => (b.score ?? 0) - (a.score ?? 0) || b.latest - a.latest
    : (a, b) => heat(b.id) - heat(a.id) || b.latest - a.latest)
  const genres = discoverGenres(browsable.map((r) => r.genres))
  // Home's Discover band: a row per genre, each in this order (trending, unless asked otherwise), in one answer rather than
  // a request per row. A show sits in every genre it has; a genre with only a couple of shows makes no row.
  if (q.rows) {
    // `total` is the whole genre, not the 30 a row holds: the row's "See all" says how many its own page (?genre=) has.
    const rows = genres.map((g) => { const all = list.filter((r) => inDiscoverGenre(r.genres, g)); return { genre: g, total: all.length, series: all.slice(0, 30) } }).filter((r) => r.series.length >= 3)
    const asked = new Set<number>()
    for (const r of rows) for (const x of r.series.slice(0, 10)) if (!asked.has(x.id) && (x.rating === 'Unrated' || x.score == null)) { asked.add(x.id); queueRating(x.id) }
    return { total: list.length, sort, rows }
  }
  const slice = list.slice(page * per, page * per + per)
  slice.filter((r) => r.rating === 'Unrated' || r.score == null).forEach((r) => queueRating(r.id)) // Home and search did this; Discover did not, so what only Discover showed never got stars
  return { total: list.length, page, per, sort, genre: q.genre ?? null, genres, series: slice }
})

app.get('/api/series/:id', auth, async (req) => {
  const id = Number((req.params as any).id)
  if (!canViewSeries(req.user, id)) throw notFound()
  const have = (db.prepare('SELECT COUNT(*) AS n FROM releases WHERE series_id = ?').get(id) as any).n
  const synced = db.prepare('SELECT 1 FROM series_sync WHERE series_id = ?').get(id)
  // The page must not wait on BTN once we know the show: sync inline only when it has never been read in full, otherwise refresh in the background.
  const sync = ensureSynced(id)
  if (!have || !synced) await sync
  if (!seasonsOf(id)) throw notFound('This show is not available yet')
  queueRating(id) // no-op when its rating and score are recent; otherwise the next visit shows the IMDb score
  // Reading a season pack's .torrent for its episode list is waited for (under 4 s), because without it a season is one
  // "Season N" entry. The details and episode-info lookups (TMDB, TVmaze, Wikipedia, YouTube's checks) are NOT: they often
  // take longer than that, and holding the page for them made every show's first open sit on the placeholder for the
  // full 4 s. The page is drawn at once with what is known and marked `filling`; it then asks again with ?wait=1, which
  // waits for the lookups, and redraws in place (see seriesView in app.js).
  const packs = ensurePackFiles(id, undefined, 10 * 60_000)
  let looked = false
  const looking = Promise.all([queueDetails(id), queueEpisodeInfo(id)]).finally(() => { looked = true })
  const wait = (req.query as any)?.wait === '1'
  await Promise.race([Promise.all([packs, wait ? looking : null]), new Promise((r) => setTimeout(r, wait ? 15_000 : 4000).unref())])
  await new Promise((r) => setImmediate(r)) // a lookup with nothing to do has already settled: let its finally run before `looked` is read
  const info = db.prepare(`SELECT ${seriesCols}, MAX(genres) AS genres, MAX(youtube_trailer) AS trailer FROM releases WHERE series_id = ? GROUP BY series_id`).get(id) as any
  if (!info) throw notFound()
  const d = getDetails(id)
  db.prepare('UPDATE my_list SET seen_at = ?1 WHERE user_id = ?2 AND series_id = ?3 AND seen_at IS NOT ?1').run(info.latest, req.user!.id, id) // clears the "new episode" badge
  let genres: string[] = []
  try { genres = JSON.parse(info.genres ?? '[]') } catch { /* none */ }
  const { trailer, ...rest } = info
  // Checked trailers only, once the show has been looked up (BTN's own link can be private, removed, or another show's); its
  // link is used only until then. The player tries them in turn.
  const trailerIds = d ? d.trailers : [] // BTN's own link is not shown unchecked: it is sometimes another show's, or a film's
  const trailerId = trailerIds[0] ?? null
  // Only episodes are exposed: sources are chosen server-side, and torrent_link (passkey!) never leaves the server.
  // Per-file progress: "ready to watch" means THIS episode's file is on disk in full, not that its release exists.
  const episodes = await withFileProgress(buildEpisodes(id, req.user!.id))
  const cur = currentEpisode(episodes)
  return {
    // Titles, pictures, the trailer or cast are still being looked up: the page asks again (?wait=1) and redraws.
    ...(looked || wait ? {} : { filling: true }),
    // The episode this person is on (the one they played last, or the next once it is finished), for Resume.
    current: cur < 0 ? null : { season: episodes[cur].season, label: episodes[cur].label },
    // The soonest of this show's downloads that is leaving and that this person has not finished, for a note on the show page.
    leavesAt: leavingSoonFor(req.user!).filter((l) => l.seriesId === id).map((l) => l.leavesAt as number).sort((a, b) => a - b)[0] ?? null,
    series: { ...rest, genres, inList: !!db.prepare('SELECT 1 FROM my_list WHERE user_id = ? AND series_id = ?').get(req.user!.id, id), vote: (db.prepare('SELECT vote FROM votes WHERE user_id = ? AND series_id = ?').get(req.user!.id, id) as any)?.vote ?? 0, year: d?.year ?? null, overview: d?.overview ?? null, cast: (d?.cast ?? []).map((c, n) => ({ name: c.name, role: c.role, photo: c.photo ? `/api/cast/${id}/${n}` : null })), trailerId, trailerIds, trailerThumb: trailerId ? `/api/art/${id}/trailer` : null, ...getRating(id) },
    episodes: withInfo(id, episodes),
  }
})

// ---- A show's download progress on its own (I11) --------------------------------------------------------------------
// The show page reads this every few seconds while episodes are arriving, in place of the whole show: no BTN sync, no pack
// listing, no lookups, no rating, cast or summary -- only how far each episode's own file has got. `files` lists the
// episodes whose file is arriving (some of it here, not all); `done` counts those whose file is here in full and `episodes`
// all of them, so the page can tell when something changed in kind (one finished or stopped, the list itself changed) and
// only then read the whole show again. Seen by the same people as the show itself.
app.get('/api/series/:id/progress', auth, async (req) => {
  const id = Number((req.params as any).id)
  if (!canViewSeries(req.user, id)) throw notFound()
  const eps = await withFileProgress(buildEpisodes(id, req.user!.id))
  return {
    episodes: eps.length,
    done: eps.filter((e) => e.onServer).length,
    files: eps.filter((e) => !e.onServer && (e.fileProgress ?? 0) > 0)
      .map((e) => ({ season: e.season, label: e.label, torrentId: e.torrentId, fileIndex: e.fileIndex, progress: e.fileProgress, state: 'downloading' })),
  }
})
// ---- end of the show's progress ----------------------------------------------------------------------------------------

/** Add each episode's title, summary, length and still image when we know them. */
function withInfo<T extends { season: number | null; episode: number | null; watched: boolean; position: number; label: string }>(seriesId: number, eps: T[]) {
  const info = episodeInfoFor(seriesId)
  return eps.map((e) => {
    const i = e.season !== null && e.episode !== null ? info.get(`${e.season}|${e.episode}`) : undefined
    return { ...e, title: i?.name ?? null, overview: i?.overview ?? null, runtime: i?.runtime ?? null, still: e.season !== null && e.episode !== null ? `/api/still/${seriesId}/${e.season}/${e.episode}` : null } // always asked for: the server falls back to the show's artwork
  })
}

/** An episode's still image from our own cache. */
app.get('/api/still/:id/:s/:e', auth, async (req, reply) => {
  const { id, s, e } = req.params as any
  if (!canViewSeries(req.user, Number(id))) return reply.code(404).send({ error: 'no image' })
  const art = await getStill(Number(id), Number(s), Number(e))
  if (!art) return reply.code(404).send({ error: 'no image' })
  return reply.type(art.type).header('cache-control', 'private, max-age=604800').header('x-content-type-options', 'nosniff').send(createReadStream(art.path))
})

const NEW_DAYS = 7
/** How many most-wanted shows the home screen's Queue is offered (it draws eight and keeps the rest to refill from). */
const GRAB_SIZE = 16
/**
 * Three words for a show, Netflix's way ("Gritty · Suspenseful · Drama"): the feel its genres give, then the genres
 * themselves to make up three. Shown under the show's name on the home screen's screensaver.
 */
const MOODS: [RegExp, string][] = [
  [/crime|western|war\b/i, 'Gritty'], [/thriller|mystery|suspense/i, 'Suspenseful'], [/horror|supernatural/i, 'Scary'],
  [/comedy|sitcom/i, 'Funny'], [/sci|fantasy/i, 'Imaginative'], [/action|adventure/i, 'Exciting'], [/romance/i, 'Romantic'],
  [/family|kids|children/i, 'Feel-good'], [/documentary|history|biography/i, 'Eye-opening'], [/drama/i, 'Emotional'],
  [/reality|game show/i, 'Bingeworthy'], [/anim|anime/i, 'Animated'],
]
const GENRE_WORD: [RegExp, string][] = [[/drama/i, 'Drama'], [/comedy|sitcom/i, 'Comedy'], [/crime/i, 'Crime'], [/thriller/i, 'Thriller'], [/mystery/i, 'Mystery'],
  [/sci/i, 'Sci-Fi'], [/fantasy/i, 'Fantasy'], [/horror/i, 'Horror'], [/action/i, 'Action'], [/documentary/i, 'Documentary'], [/reality/i, 'Reality'], [/anim/i, 'Animation']]
export function moodTags(genres: string[]): string[] {
  const out: string[] = []
  const add = (w: string) => { if (out.length < 3 && !out.includes(w)) out.push(w) }
  for (const [re, w] of MOODS) if (out.length < 2 && genres.some((g) => re.test(g))) add(w)
  for (const [re, w] of GENRE_WORD) if (genres.some((g) => re.test(g))) add(w)
  for (const [re, w] of MOODS) if (genres.some((g) => re.test(g))) add(w)
  return out
}
const genresOf = (r: any): string[] => {
  const raw = String(r.genres ?? '[]')
  let g = genreLists.get(raw)
  if (!g) {
    try { g = (JSON.parse(raw) as any[]).map((x) => String(x).trim()).filter(Boolean) } catch { g = [] }
    if (genreLists.size > 5000) genreLists.clear()
    genreLists.set(raw, g)
  }
  return g
}
/** Each distinct list read once: thousands of shows share a few hundred, and Home and Discover read every show's each time. */
const genreLists = new Map<string, string[]>()

/**
 * Netflix-style home: your own rows first (My List, "Because you watched"), then what is trending and the newest shows from HBO,
 * Crave, Showcase, Disney+, Apple TV+ and Paramount+, then more of those under one genre each. Shows on a hidden service
 * (Netflix, Disney+, Prime Video) are left off the discovery rows; see HIDDEN_STREAMERS in networks.ts. Discovery rows hold ten shows (see home.ts).
 */
/** How many shows from the top of the TV's home screen have their trailer saved on the box ahead of time (see /api/home). */
const TV_TRAILERS_AHEAD = 24
/** When /api/home last had each show's details looked up, and its trailer kept for a television (ms). */
const homeWarmed = new Map<number, number>(), homeKept = new Map<number, number>()
const HOME_WARM_EVERY = 3600_000
/** Whether a show is due its look-ahead again (at most hourly), noting that it is being done now. */
export function homeDue(seen: Map<number, number>, id: number, t: number): boolean {
  if ((seen.get(id) ?? 0) > t - HOME_WARM_EVERY) return false
  seen.set(id, t)
  if (seen.size > 5000) for (const [k, at] of seen) if (at <= t - HOME_WARM_EVERY) seen.delete(k)
  return true
}

/** "S1:E3", or the release's own label ("S01E05E06" as "S1:E5–6") when the episode has no number: as the app says it (epShort). */
function epShort(e: { season: number | null; episode: number | null; label: string }) {
  if (e.season != null && e.episode != null) return `S${e.season}:E${e.episode}`
  return String(e.label ?? '').replace(/^S(\d+)E(\d+)(?:-?E(\d+))?$/i, (_, a, b, c) => `S${+a}:E${+b}${c ? '–' + +c : ''}`)
}

/**
 * What the home screen's billboard shows under the show's name, so the page need not ask for the whole show (its every
 * episode, with a pack read and lookups on the way) on each visit to Home: the summary, rating, score, year and genres,
 * and the episode its Play button starts -- the same one the show page's Resume would (nextEpisode in app.js): the episode
 * this person is on when it can be played, else the first available one they have not watched. `current` is that
 * episode as the show page's answer gives it, for the page to put its own unsaved progress over. `filling`: the show's
 * details are still being looked up (the summary and year may come with a later answer).
 */
function billboardDetail(row: any, userId: number) {
  const d = getDetails(row.id)
  const eps = buildEpisodes(row.id, userId)
  const cur = currentEpisode(eps)
  const resume = cur >= 0 && eps[cur].available ? eps[cur] : null
  const ep = resume ?? eps.find((e) => !e.watched && e.available) ?? null
  return {
    overview: d?.overview ?? null, rating: row.rating ?? 'Unrated', score: row.score ?? null, year: d?.year ?? null, genres: (row.genres ?? []).slice(0, 3),
    current: cur < 0 ? null : { season: eps[cur].season, label: eps[cur].label },
    episode: ep && { season: ep.season, episode: ep.episode, label: ep.label },
    playHref: ep ? `#/play/${row.id}/${ep.season ?? 'x'}/${encodeURIComponent(ep.label)}` : null,
    label: ep ? `${resume ? 'Resume' : 'Play'} ${epShort(ep)}` : null,
    ...(d ? {} : { filling: true }),
  }
}
app.get('/api/home', auth, async (req) => {
  const net = netInfo()
  const all = homeRows(req.user).filter(isListed).slice(0, 1500)
  all.forEach((r) => { r.genres = genresOf(r) })
  const byId = new Map<number, any>(all.map((r) => [r.id, r]))
  // Only what this screen actually draws is looked up now, top of the screen first (see the end of this handler); the rest of
  // the 1,500 is the backlog sweep's, so OMDb's daily budget is never spent on shows nobody is looking at before the ones they are.
  const taste = tasteOf(req.user!.id, (id) => byId.get(id)?.genres ?? [])
  const fresh = now() - NEW_DAYS * 86400
  const clean = ({ genres, ...r }: any) => ({ ...r, isNew: r.latest > fresh, tags: moodTags(genres ?? []) })

  const uid = req.user!.id
  // A show with nothing watchable is not a recommendation: every copy of it is dead or unseeded, so opening it leads to a
  // page where nothing plays. It is left out of every row this screen picks -- Trending, the genre rows, the Queue's
  // suggestions, the picks -- but not out of the rows the person made themselves: My List, Ready to Watch and Continue
  // watching read `all` (or their own table) and keep such a show where they put it. See unavailableSeries().
  const empty = unavailableSeries()
  const pickable = all.filter((r) => !empty.has(r.id))
  const listed = db.prepare('SELECT series_id, seen_at FROM my_list WHERE user_id = ? ORDER BY added_at DESC').all(uid) as { series_id: number; seen_at: number | null }[]
  // hasNew: something was uploaded for a show on the list since the viewer last opened its page
  // A show in Continue Watching is not shown again anywhere else on the screen.
  // Sent with the page too (`continue`), so the home screen does not ask for the same rows again.
  const resuming = continueWatching(req.user!, hiddenSeries())
  const resume = new Set<number>(resuming.map((c: any) => c.seriesId))
  // A show this person has watched all the way through is not "ready to watch", whatever is still on the box: removing what was
  // seeded and watched can leave a few episodes seeding for BTN, and those used to keep the finished show in the Queue.
  // A finished show with something new in it (returningShows) is not finished any more, and is drawn below.
  const finished = finishedShows(uid)
  // The exception: a finished show with a new episode or season since (see returningShows) comes back, at the top of the
  // screen in its own row with a "New episode" badge, rather than staying hidden for good. Newest first. A show they put on
  // My List already says so there, and one being resumed or on the box is in the Queue, so neither is drawn twice.
  const back = returningShows(uid, finished)
  for (const id of back.keys()) finished.delete(id)
  // Ready to Watch: every show with at least one download on the server, newest download first. (CROSS JOIN: read from the few
  // downloads, not by walking every release in show order to look for one, which is what SQLite chose for the GROUP BY.) Shows already in Continue
  // Watching are drawn there instead; a downloaded show on My List is drawn here, in the top rail, rather than in the list.
  const ready = (db.prepare(`SELECT r.series_id AS id, MAX(d.added_at) AS at FROM downloads d CROSS JOIN releases r ON r.torrent_id = d.torrent_id
      WHERE d.state = 'active' AND r.series_id IS NOT NULL GROUP BY r.series_id ORDER BY at DESC`).all() as { id: number }[])
    .filter((d) => !resume.has(d.id) && !finished.has(d.id)).map((d) => byId.get(d.id)).filter(Boolean).map((r) => clean(r)) as any[]
  const isReady = new Set<number>(ready.map((r) => r.id))
  const myList = listed.filter((l) => !resume.has(l.series_id) && !isReady.has(l.series_id)).map((l) => { const r = byId.get(l.series_id); return r && { ...clean(r), hasNew: l.seen_at !== null && r.latest > l.seen_at } }).filter(Boolean) as any[]
  const taken = new Set<number>([...resume, ...myList.map((r) => r.id), ...ready.map((r) => r.id)])

  // Shows already being watched stay out of the discovery rows: they are in Continue Watching.
  const started = new Set((db.prepare('SELECT DISTINCT r.series_id AS id FROM interests i JOIN releases r ON r.torrent_id = i.torrent_id WHERE i.user_id = ? AND i.watched_at IS NULL AND i.position > 30').all(uid) as any[]).map((r) => r.id as number))
  // A show watched all the way through is not recommended again (it stays in My List and search, and shows what is new in it there).
  // finishedShows also counts a show whose download has since been deleted, which is what keeps a cleaned-up show from
  // reappearing under Recommended.
  const returning = [...back.entries()].sort((a, b) => b[1] - a[1])
    .map(([id]) => byId.get(id)).filter((r) => r && !taken.has(r.id) && !taste.hidden.has(r.id))
    .map((r) => ({ ...clean(r), hasNew: true }))
  returning.forEach((r) => taken.add(r.id))
  // The Queue's suggestions lead with what the most peers are downloading right now: seeding it is how the ratio is earned,
  // and a torrent with a crowd on it is the one that uploads. Only a show somebody could actually start (a seeder, or one the
  // viewer has not begun or finished) qualifies, and BTN's count is ignored once it is a week old. These shows are held
  // back from every other row so none is drawn twice.
  const peers = peersByShow()
  // (Only for a viewer who has a Queue to put them in; see queueOf in app.js.)
  const hasQueue = resume.size > 0 || myList.length > 0 || ready.length > 0
  const grab = !hasQueue ? [] : pickable.filter((r) => peers.has(r.id) && !taken.has(r.id) && !started.has(r.id) && !finished.has(r.id) && !taste.hidden.has(r.id) && !isHiddenService(net.get(r.id)?.streamer))
    .sort((a, b) => peers.get(b.id)! - peers.get(a.id)! || b.latest - a.latest).slice(0, GRAB_SIZE).map((r) => ({ ...clean(r), leechers: peers.get(r.id)! }))
  grab.forEach((r) => taken.add(r.id))
  // "Because you watched X": other shows sharing X's genres that this person has not started.
  let because: { name: string; liked: boolean; series: any[] } | null = null
  const last = db.prepare('SELECT r.series_id AS id FROM interests i JOIN releases r ON r.torrent_id = i.torrent_id WHERE i.user_id = ? ORDER BY i.updated_at DESC LIMIT 1').get(uid) as any
  // The last show they gave a thumbs up to leads over the last one they watched.
  const base = (taste.lastLiked != null && byId.get(taste.lastLiked)) || (last && byId.get(last.id))
  const likedBase = !!base && base.id === taste.lastLiked
  if (base) {
    const mine = new Set<string>(base.genres)
    const touched = new Set((db.prepare('SELECT DISTINCT r.series_id AS id FROM interests i JOIN releases r ON r.torrent_id = i.torrent_id WHERE i.user_id = ?').all(uid) as any[]).map((r) => r.id))
    const rec = pickable.filter((r) => !touched.has(r.id) && !taken.has(r.id) && !taste.hidden.has(r.id) && net.get(r.id)?.streamer && !isHiddenService(net.get(r.id)?.streamer)).map((r) => ({ r, score: r.genres.filter((g: string) => mine.has(g)).length + 0.5 * taste.fit(r.genres) })).filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.r.latest - a.r.latest).slice(0, ROW_SIZE).map((x) => clean(x.r))
    if (rec.length === ROW_SIZE) { because = { name: base.name, liked: likedBase, series: rec }; rec.forEach((r) => taken.add(r.id)) }
  }
  // "Picked for you": the freshest shows that suit their taste, when they have given any thumbs or finished enough to tell.
  let picked: any[] | null = null
  if (taste.genres.size) {
    const cands = pickable.filter((r) => !started.has(r.id) && !finished.has(r.id) && !taken.has(r.id) && !taste.hidden.has(r.id) && !isHiddenService(net.get(r.id)?.streamer) && taste.fit(r.genres) > 0.2)
    const rows = tasteSort(cands, taste, 40).slice(0, ROW_SIZE)
    if (rows.length === ROW_SIZE) { picked = rows.map(clean); rows.forEach((r) => taken.add(r.id)) }
  }
  const { hero, sections } = curateHome(pickable.filter((r) => !started.has(r.id) && !taste.hidden.has(r.id) && !finished.has(r.id)), net, taken, taste)
  const listIds = listed.map((l) => l.series_id)
  // Stars for what is on screen first, in the order it is drawn: the billboard, the rows at the top, then the rest.
  // Every show this screen draws has its trailer looked up ahead, in the background, in the order it is drawn (warmDetails).
  const drawn = [hero?.id, ...resuming.map((c: any) => c.seriesId), ...returning, ...ready, ...myList, ...grab, ...(because?.series ?? []), ...(picked ?? []), ...sections.flatMap((s) => s.series)]
    .map((x: any) => (typeof x === 'number' ? x : Number(x?.id))).filter(Boolean)
  // The TV app plays trailers from the box's own copies, and fetching one from YouTube the first time takes a few seconds.
  // So when a television opens the home screen, the first trailer of each show near the top is saved on the box in the
  // background (one at a time, the billboard and top rows first); holding one of them then starts at once, from disk.
  // Each at most once an hour per show (see homeDue): every /api/home -- a quiet redraw, each profile, each television --
  // used to queue all of it again.
  const tv = /Android TV/i.test(String(req.headers['user-agent'] ?? ''))
  const t = Date.now()
  const lookUp = new Set(drawn.filter((id) => homeDue(homeWarmed, id, t)))
  const ahead = new Set(tv ? drawn.slice(0, TV_TRAILERS_AHEAD).filter((id) => homeDue(homeKept, id, t)) : [])
  const due = drawn.filter((id) => lookUp.has(id) || ahead.has(id))
  if (due.length) warmDetails(due, ahead.size ? (id) => { if (!ahead.has(id)) return; const v = getDetails(id)?.trailers?.[0]; if (v) void keepTrailer(v).catch(() => null) } : undefined)
  // The billboard's episodes come from its season packs' file lists: read ahead, so the next answer names the episode.
  if (hero && lookUp.has(hero.id)) void ensurePackFiles(hero.id, undefined, 10 * 60_000).catch(() => null)
  prioritizeRatings(drawn)
  return { hero: hero && { ...clean(hero), detail: billboardDetail(hero, uid) }, listIds, sections: sections.map((s) => ({ title: s.title, series: s.series.map(clean) })), checking: unsyncedCount(), continue: resuming, myList, ready, because, picked, grab, returning }
})

/** Thumbs up (1), thumbs down (-1) or clear (0) for a show. Feeds the home screen's picks. */
app.post('/api/vote', auth, async (req) => {
  const { seriesId, vote } = (req.body ?? {}) as any
  const id = Number(seriesId), v = Number(vote)
  if (!Number.isInteger(id) || !canViewSeries(req.user, id) || ![-1, 0, 1].includes(v)) throw notFound()
  if (v) db.prepare('INSERT INTO votes (user_id, series_id, vote, voted_at) VALUES (?,?,?,?) ON CONFLICT(user_id, series_id) DO UPDATE SET vote = excluded.vote, voted_at = excluded.voted_at').run(req.user!.id, id, v, now())
  else db.prepare('DELETE FROM votes WHERE user_id = ? AND series_id = ?').run(req.user!.id, id)
  return { vote: v }
})

/** Add or remove a show from the viewer's own list. */
app.post('/api/mylist', auth, async (req) => {
  const { seriesId, on } = req.body as any
  const id = Number(seriesId)
  if (!Number.isInteger(id) || !canViewSeries(req.user, id) || !seasonsOf(id)) throw notFound()
  // Putting a show on the list is the person asking for it back: a hidden one stops being hidden.
  if (on) unhideSeries(id)
  if (on) db.prepare('INSERT OR IGNORE INTO my_list (user_id, series_id, added_at, seen_at) VALUES (?,?,?,(SELECT MAX(time) FROM releases WHERE series_id = ?))').run(req.user!.id, id, now(), id)
  else db.prepare('DELETE FROM my_list WHERE user_id = ? AND series_id = ?').run(req.user!.id, id)
  return { inList: !!on }
})

app.get('/api/continue', auth, async (req) => ({ items: continueWatching(req.user!, hiddenSeries()) }))

/**
 * Something to watch while an episode downloads for the first time: episodes already whole on the box, one per show, from
 * shows other than `not`, for the wait screen's carousel. Shows being watched come first (their next or part-watched
 * episode), then ones that are ready to watch (the newest download first); at most eight. `item` is the first of them, or
 * null when there is nothing on the box to offer.
 */
const MEANWHILE_MAX = 8
app.get('/api/meanwhile', auth, async (req) => {
  const user = req.user!, not = Number((req.query as any).not)
  const hidden = hiddenSeries(), finished = finishedShows(user.id)
  // Whole, not merely held: a single still downloading was offered here as something to watch while another one downloads.
  const whole = (e: any) => e && e.onServer && e.available !== false && (e.isPack && e.fileIndex != null ? fileWasDone(e.torrentId, e.fileIndex) : anyFileDone(e.torrentId))
  const items: any[] = [], seen = new Set<number>([not])
  const offer = (seriesId: number, series: string, e: any) => {
    seen.add(seriesId)
    items.push({ seriesId, series, season: e.season, label: e.label, title: (e as any).title ?? null,
      left: !e.watched && e.position > 30 && e.duration ? Math.max(1, Math.ceil((e.duration - e.position) / 60)) : 0 })
  }
  for (const c of continueWatching(user, hidden)) {
    if (items.length >= MEANWHILE_MAX) break
    if (seen.has(c.seriesId)) continue
    const e = buildEpisodes(c.seriesId, user.id).find((x) => x.label === c.label && x.season === c.season)
    if (whole(e)) offer(c.seriesId, c.series, e)
  }
  if (items.length < MEANWHILE_MAX) {
    const ready = db.prepare(`SELECT r.series_id AS id, MAX(r.series) AS name, MAX(d.added_at) AS at FROM downloads d CROSS JOIN releases r ON r.torrent_id = d.torrent_id
      WHERE d.state = 'active' AND r.series_id IS NOT NULL GROUP BY r.series_id ORDER BY at DESC LIMIT 25`).all() as { id: number; name: string }[]
    for (const r of ready) {
      if (items.length >= MEANWHILE_MAX) break
      if (seen.has(r.id) || hidden.has(r.id) || finished.has(r.id) || !canViewSeries(user, r.id)) continue
      const eps = buildEpisodes(r.id, user.id), k = currentEpisode(eps)
      if (k >= 0 && whole(eps[k])) offer(r.id, r.name, eps[k])
    }
  }
  return { item: items[0] ?? null, items }
})

/** Season packs already watched by others and about to be removed, which this person never opened (see updateLeaving in retention.ts). */
app.get('/api/leaving', auth, async (req) => ({ items: leavingSoonFor(req.user!) }))

/** "Keep it": the prompt's answer that stops the leaving clock. Writes a hold for this person. */
app.post('/api/leaving/keep', auth, async (req, reply) => {
  const torrentId = Number((req.body as any)?.torrentId)
  if (!Number.isFinite(torrentId)) return reply.code(400).send({ error: 'torrentId is required' })
  const sid = (db.prepare('SELECT series_id FROM releases WHERE torrent_id = ?').get(torrentId) as any)?.series_id
  if (sid != null && !canViewSeries(req.user!, Number(sid))) return reply.code(404).send({ error: 'Not found' })
  try {
    return keepFor(req.user!.id, torrentId)
  } catch (e) {
    return reply.code(409).send({ error: (e as Error).message })
  }
})

/** "Let it go": this person is done with it unwatched, so they stop holding it. Others' holds are untouched. */
app.post('/api/leaving/let-go', auth, async (req, reply) => {
  const torrentId = Number((req.body as any)?.torrentId)
  if (!Number.isFinite(torrentId)) return reply.code(400).send({ error: 'torrentId is required' })
  const sid = (db.prepare('SELECT series_id FROM releases WHERE torrent_id = ?').get(torrentId) as any)?.series_id
  if (sid != null && !canViewSeries(req.user!, Number(sid))) return reply.code(404).send({ error: 'Not found' })
  return letGoFor(req.user!.id, torrentId)
})

/** Rating guard for every route that names a torrent: a restricted user cannot reach a blocked show's streams. */
const torrentGuard = async (req: any, reply: any) => {
  if (!req.user) return // our own ffmpeg (internal key)
  const t = Number(req.params?.t ?? req.body?.torrentId)
  const sid = (db.prepare('SELECT series_id FROM releases WHERE torrent_id = ?').get(t) as any)?.series_id
  if (sid !== undefined && !canViewSeries(req.user, sid)) return reply.code(404).send({ error: 'Not found' })
}
const guarded = { preHandler: [requireUser, torrentGuard] }

/** A cast member's photo from our own cache. */
app.get('/api/cast/:id/:i', auth, async (req, reply) => {
  const { id, i } = req.params as any
  if (!canViewSeries(req.user, Number(id))) return reply.code(404).send({ error: 'no image' })
  const art = await getCastPhoto(Number(id), Number(i))
  if (!art) return reply.code(404).send({ error: 'no image' })
  return reply.type(art.type).header('cache-control', 'private, max-age=604800').header('x-content-type-options', 'nosniff').send(createReadStream(art.path))
})

/** Just the trailer links for a show, for the Home billboard: no lookups waited on and nothing marked as seen, unlike the show page. */
app.get('/api/trailer/:id', auth, async (req, reply) => {
  const id = Number((req.params as any).id)
  if (!canViewSeries(req.user, id)) return reply.code(404).send({ error: 'no trailer' })
  let d = getDetails(id)
  if (!d) { await Promise.race([queueDetails(id).catch(() => {}), new Promise((r) => setTimeout(r, 8000).unref())]); d = getDetails(id) } // BTN's own link is never served unchecked
  const ids = d ? d.trailers : []
  // Still being looked up: said so, so the page asks again rather than deciding this show has no trailer. `clips` are the
  // cast and makers talking about the show, played after the trailers while a first download is waited for.
  return { ids: ids.slice(0, 3), clips: d?.clips ?? [], pending: !d && detailsPending(id) }
})

/**
 * A trailer as a plain video file, for the TV app (see ytdirect.ts), byte ranges and all, so the television plays it in an
 * ordinary <video> like an episode. Only a trailer this show really has. Read from the box once it has been kept there;
 * until then fetched from YouTube a piece at a time (one long download was cut off partway, and the trailer with it) and
 * kept for next time. 502 when it cannot be had, and the page then uses YouTube's own player instead.
 */
app.get('/api/trailer/:id/video', auth, async (req, reply) => {
  const id = Number((req.params as any).id), v = String((req.query as any).v ?? '')
  const dv = getDetails(id)
  if (!canViewSeries(req.user, id) || ![...(dv?.trailers ?? []), ...(dv?.clips ?? [])].includes(v)) return reply.code(404).send({ error: 'no trailer' })
  const span = (total: number) => {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''))
    if (!m || (m[1] === '' && m[2] === '')) return { a: 0, b: total - 1, partial: false }
    const a = m[1] === '' ? Math.max(0, total - Number(m[2])) : Number(m[1])
    const b = m[1] === '' || m[2] === '' ? total - 1 : Math.min(total - 1, Number(m[2]))
    return { a, b, partial: true }
  }
  const send = (total: number, type: string, body: (a: number, b: number) => NodeJS.ReadableStream) => {
    const { a, b, partial } = span(total)
    if (a >= total || a > b) return reply.code(416).header('content-range', `bytes */${total}`).send()
    reply.code(partial ? 206 : 200).header('content-type', type).header('accept-ranges', 'bytes').header('cache-control', 'private, max-age=600')
      .header('content-length', String(b - a + 1))
    if (partial) reply.header('content-range', `bytes ${a}-${b}/${total}`)
    return reply.send(body(a, b))
  }
  const kept = keptTrailer(v)
  if (kept) return send(kept.size, 'video/mp4', (a, b) => createReadStream(kept.path, { start: a, end: b }))
  const ac = new AbortController()
  req.raw.on('close', () => ac.abort())
  let head
  try { head = await trailerHead(v, ac.signal) } catch {
    // No file to pass through: yt-dlp fetches the trailer whole itself (joining picture and sound if it has to), and it is
    // played from the box. The TV waits for it with "Loading trailer…" up.
    if (ac.signal.aborted) return reply.code(502).send({ error: 'no direct trailer' })
    const k = (await downloadTrailer(v)) ? keptTrailer(v) : null
    if (k && !ac.signal.aborted) return send(k.size, 'video/mp4', (a, b) => createReadStream(k.path, { start: a, end: b }))
    return reply.code(502).send({ error: 'no direct trailer' })
  }
  void keepTrailer(v).catch(() => {})
  return send(head.total, head.type, (a, b) => trailerBytes(v, a, b, head.first, ac.signal).on('error', () => {}))
})
/** Start working out where a show's first trailer is, without waiting for it: asked by the TV while a show is highlighted,
    so that holding OK on it has nothing left to look up. */
app.get('/api/trailer/:id/prep', auth, async (req, reply) => {
  const id = Number((req.params as any).id)
  if (!canViewSeries(req.user, id)) return reply.code(404).send({ error: 'no trailer' })
  const dp = getDetails(id)
  const first = dp?.trailers?.[0]
  // all=1: the first-download screen, which plays every trailer and then the clips, one after another for as long as the
  // download takes: each is kept in turn (keepTrailer runs one at a time), so each plays sharp from the box.
  if ((req.query as any).all === '1' && dp) for (const v of [...dp.trailers.slice(0, 3), ...dp.clips]) void keepTrailer(v).catch(() => null)
  // Kept on the box: downloaded sharp by yt-dlp, or else passed through from YouTube (keepTrailer tries both).
  else if (first) void keepTrailer(first).catch(() => null)
  // Not looked up yet: look it up, then get its video ready, both in the background.
  else void queueDetails(id).then(async () => { const v = getDetails(id)?.trailers?.[0]; if (v) return keepTrailer(v) }).catch(() => null)
  return { ok: !!first }
})

/** "Did you know" facts about a show, for the screen shown while its first episode downloads (see facts.ts). Never an error: no facts is an answer. */
app.get('/api/series/:id/facts', auth, async (req) => {
  const id = Number((req.params as any).id)
  if (!canViewSeries(req.user, id)) throw notFound()
  return factsFor(id).catch(() => ({ facts: [], source: null }))
})

/** Artwork is served from our own cache; the browser never talks to BTN's image host. */
app.get('/api/art/:id/:kind', auth, async (req, reply) => {
  const { id, kind } = req.params as any
  if (!canViewSeries(req.user, Number(id))) return reply.code(404).send({ error: 'no artwork' })
  if (kind !== 'poster' && kind !== 'banner' && kind !== 'trailer' && kind !== 'logo' && kind !== 'clean') return reply.code(404).send({ error: 'unknown artwork' })
  // ?w= asks for a poster or banner cut down to one of the known widths (a television's tiles); anything else gets the original.
  const w = Number((req.query as any)?.w)
  const cut = (kind === 'poster' && (POSTER_WIDTHS as readonly number[]).includes(w)) || (kind === 'banner' && (BANNER_WIDTHS as readonly number[]).includes(w))
  const art = cut ? await getPosterThumb(Number(id), w, kind) : await getArt(Number(id), kind)
  if (!art) return reply.code(404).send({ error: 'no artwork' })
  return reply.type(art.type).header('cache-control', 'private, max-age=86400').header('x-content-type-options', 'nosniff').send(createReadStream(art.path))
})

// ---- playback ---------------------------------------------------------------
app.post('/api/play', guarded, async (req) => {
  const { torrentId, fileIndex } = req.body as any
  return startPlayback(req.user!.id, Number(torrentId), fileIndex === undefined ? undefined : Number(fileIndex))
})

const cleanIds = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 10) : [])

/** The one-tap path: pick the best source (1080p, else 4K) and start playing. `avoid` = sources that already failed for this viewer. */
app.post('/api/watch', auth, async (req) => {
  ;(req as any).flixT0 = Date.now()
  const { seriesId, season, label } = req.body as any
  const avoid = new Set(cleanIds((req.body as any).avoid))
  if (!canViewSeries(req.user, Number(seriesId))) throw notFound('That show is not available')
  if (avoid.size) { // the viewer was moved to another source: stop holding the one that did not work
    db.prepare(`UPDATE interests SET released_at = ? WHERE user_id = ? AND watched_at IS NULL AND torrent_id IN (${[...avoid].map(() => '?').join(',')})`).run(now(), req.user!.id, ...avoid)
  }
  await ensurePackFiles(Number(seriesId), avoid)
  // withInfo adds each episode's own summary, so the player's pause card can show the episode's description
  // without a second lookup -- the same shapes the series page already serves.
  const eps = withInfo(Number(seriesId), buildEpisodes(Number(seriesId), req.user!.id, avoid))
  const i = eps.findIndex((e) => e.season === (season ?? null) && e.label === label)
  if (i < 0) throw Object.assign(new Error(avoid.size ? 'There is no other source for this episode.' : 'That episode is not available'), { statusCode: 404 })
  const ep = eps[i]
  if (!ep.available) throw Object.assign(new Error('Nobody is sharing this episode right now. Please try again later.'), { statusCode: 503 })
  const play = await startPlayback(req.user!.id, ep.torrentId, undefined, { episodeLabel: ep.isPack && ep.episode === null ? undefined : ep.label })
  const ni = eps.findIndex((e, j) => j > i && e.available)
  const next = ni < 0 ? undefined : eps[ni]
  const seriesName = (db.prepare('SELECT series FROM releases WHERE series_id = ? LIMIT 1').get(Number(seriesId)) as any)?.series
  const titles = episodeInfoFor(Number(seriesId))
  const nameOf = (e: { season: number | null; episode: number | null }) => (e.season !== null && e.episode !== null ? titles.get(`${e.season}|${e.episode}`)?.name ?? null : null)
  // Progress is kept per episode (it follows the episode across releases), but startPlayback only knows the position of this
  // exact file. When the episode now comes from another release than the one it was started on, that is 0 and the episode
  // restarted: fall back to where the episode itself was left.
  let position = play.position > 5 || ep.watched ? play.position : ep.position
  // Watching a finished episode again: its file says 0 (it was watched), but a viewer who stopped partway through the
  // second time wants to come back there, not to the start. A position written well after it was marked watched, that is
  // not itself in the credits, is a rewatch in progress.
  if (ep.watched && position <= 5) {
    const r = db.prepare('SELECT position, duration, watched_at, updated_at FROM interests WHERE user_id = ? AND torrent_id = ? AND file_index = ?').get(req.user!.id, play.torrentId, play.fileIndex) as any
    if (r?.watched_at && r.updated_at - r.watched_at > 60 && r.position > 30 && !watchedAt(play.torrentId, play.fileIndex, r.position, r.duration)) position = r.position
  }
  // On the box already? This episode's own file decides, not the release's flag: an episode that finished inside a season pack
  // still downloading is ready to play, and used to get the first-download screen (trailer, facts, "Nobody has watched this
  // one yet") anyway. See episodeOnBox for what counts; the flag is only the fallback for when the engine cannot be asked.
  const here = await Promise.race([episodeOnBox(play.torrentId, play.fileIndex).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 2000).unref())])
  const onDisk = here ?? !!ep.onServer
  diag('play', 'opened an episode', { user: req.user!.id, series: Number(seriesId), label: ep.label, season: ep.season, torrent: ep.torrentId, file: play.fileIndex, quality: ep.quality, onServer: onDisk, pack: !!ep.isPack, avoid: [...avoid], position: Math.round(position), next: next?.label ?? null, ms: Math.round((Date.now() - (req as any).flixT0) || 0) })
  return { ...play, position, seriesName, quality: ep.quality, title: ep.label, episodeTitle: nameOf(ep),
    // For the wait screen: whether this is the first time the episode is fetched (it is not on the box yet), and what it is about.
    firstTime: !onDisk, overview: (ep as any).overview ?? null,
    // Minutes, from TMDB or TVmaze: how long the episode runs, which is what the wait screen's bar needs to say when it can
    // start (see showWaiting in player.js) before the file has been read.
    runtime: ep.season !== null && ep.episode !== null ? titles.get(`${ep.season}|${ep.episode}`)?.runtime ?? null : null,
    next: next ? { season: next.season, label: next.label, title: nameOf(next) } : null }
})

/**
 * The opening minutes of the episode after this one, cut now so that it starts at once (prebuildHead). Only for an episode
 * already on the server: its file is found from the pack's list, or from the hold autoFetch wrote for this person.
 */
async function headOfNext(userId: number, seriesId: number, season: number | null, label: string) {
  const eps = buildEpisodes(seriesId, userId)
  const i = eps.findIndex((e) => e.season === season && e.label === label)
  const next = i < 0 ? undefined : eps.slice(i + 1).find((e) => e.available)
  if (!next || !next.onServer) return
  const f = next.fileIndex ?? (db.prepare('SELECT file_index FROM interests WHERE user_id = ? AND torrent_id = ? ORDER BY updated_at DESC LIMIT 1').get(userId, next.torrentId) as { file_index: number } | undefined)?.file_index
  if (f == null) return
  await prebuildHead(next.torrentId, f)
}

/**
 * The file the player names, only when its torrent is one of this show's: the show is what was rating-checked, and a torrent
 * id from another show (one this person may not see, say) would switch on that pack's next file and skip the real next episode.
 */
function showFileRef(body: unknown, seriesId: number) {
  const ref = fileRef(body)
  if (ref.torrentId <= 0) return ref
  const r = db.prepare('SELECT series_id FROM releases WHERE torrent_id = ?').get(ref.torrentId) as { series_id: number | null } | undefined
  return r?.series_id === seriesId ? ref : { torrentId: -1, fileIndex: -1 }
}

/** Partway through an episode: line up the next one (see autodl.ts for the limits). Quiet by design: it never fails the player. */
app.post('/api/prefetch', auth, async (req) => {
  const { seriesId, season, label } = req.body as any
  if (!canViewSeries(req.user, Number(seriesId))) return { ok: false }
  const uid = req.user!.id
  void autoNext(uid, Number(seriesId), season ?? null, String(label ?? '')).then(() => headOfNext(uid, Number(seriesId), season ?? null, String(label ?? ''))).catch(() => {})
  // No room for it: said back, so the player can stop and ask ("Sorry for the interruption") rather than leave the next
  // episode quietly not coming. The file after this one in a pack, else the next single episode.
  const { torrentId, fileIndex } = showFileRef(req.body, Number(seriesId))
  const noRoom = (torrentId > 0 ? await nextFileNoRoom(torrentId, fileIndex).catch(() => null) : null)
    ?? nextEpisodeNoRoom(uid, Number(seriesId), season ?? null, String(label ?? ''))
  return { ok: true, ...(noRoom ? { noRoom } : {}) }
})
/** Yes, get the next episode now: room was made, or the person is happy to go below the pre-download pause. */
app.post('/api/space/next', auth, async (req) => {
  const { seriesId, season, label } = req.body as any
  if (!canViewSeries(req.user, Number(seriesId))) throw notFound()
  const { torrentId, fileIndex } = showFileRef(req.body, Number(seriesId))
  const ok = (torrentId > 0 && await forceNextFile(torrentId, fileIndex)) || await fetchNextNow(req.user!.id, Number(seriesId), season ?? null, String(label ?? ''))
  return { ok }
})

/**
 * What a download request would fetch, worked out once for the sheet's sizes and for the request itself, so what the page warns about
 * and what the server refuses cannot disagree. One torrent per start (a season pack already brings all of its files, and counts in
 * full, as it is fetched whole), the unwatched, playable episodes only, and nothing already on the box. `bytes` is what is not
 * already in the download engine: a torrent that is there needs no new space.
 */
function downloadPlan(id: number, uid: number, pick: { season?: number | null; label?: string } = {}) {
  const only = pick.season !== undefined
  const todo = new Map<number, { label: string; isPack: boolean; episode: number | null; season: number | null; bytes: number }>()
  const seasons = new Map<string, { season: number | null; episodes: number; torrents: Set<number> }>()
  let episodes = 0
  for (const e of buildEpisodes(id, uid)) {
    if (!e.available || e.watched) continue
    if (only && (e.season ?? null) !== pick.season) continue
    if (typeof pick.label === 'string' && e.label !== pick.label) continue // one episode: its own download button
    episodes++
    const k = String(e.season ?? 'x')
    const sn = seasons.get(k) ?? seasons.set(k, { season: e.season ?? null, episodes: 0, torrents: new Set() }).get(k)!
    sn.episodes++; sn.torrents.add(e.torrentId)
    if (!todo.has(e.torrentId)) {
      const here = !!db.prepare("SELECT 1 FROM downloads WHERE torrent_id = ? AND state = 'active'").get(e.torrentId)
      const size = Number((db.prepare('SELECT size FROM releases WHERE torrent_id = ?').get(e.torrentId) as { size: number } | undefined)?.size ?? 0)
      todo.set(e.torrentId, { label: e.label, isPack: e.isPack, episode: e.episode, season: e.season ?? null, bytes: here ? 0 : size })
    }
  }
  const per = [...seasons.values()].map((sn) => ({ season: sn.season, episodes: sn.episodes, bytes: [...sn.torrents].reduce((n, t) => n + (todo.get(t)?.bytes ?? 0), 0) }))
  return { todo, episodes, bytes: [...todo.values()].reduce((n, t) => n + t.bytes, 0), seasons: per }
}
const spaceNow = () => { const d = diskInfo(); return d ? { free: d.free, total: d.total, floor: freeFloor(d), room: Math.max(0, d.free - freeFloor(d)) } : null }
const niceGb = (b: number) => { const g = b / GIB; return g >= 100 ? `${Math.round(g)} GB` : `${g.toFixed(g >= 10 ? 0 : 1)} GB` }

/** Everything in the engine, by hash, in one question: pages that list the downloads used to ask about each one on its own. */
const engineByHash = async () => new Map((await engine.listAll().catch(() => [])).map((t) => [t.hash.toLowerCase(), t]))
/**
 * Low on space: what could go to make room, best first. Only what is safe to take: the whole file is here, BTN's seeding goal
 * is met on it, and nobody is partway through it. Two tiers, per show: what everyone who wanted it has watched ('watched'),
 * then what is done seeding but not watched by everyone yet ('seeded') -- that one can be fetched again (and seeded again)
 * when someone wants it, so it may go when the space is needed now. Biggest first within a tier. The ids never leave the
 * server: removing works the list out again (see /api/space/free), so a page can never name something unsafe.
 */
type SpaceItem = { seriesId: number; name: string; tier: 'watched' | 'seeded'; bytes: number; episodes: number; waiting: string[]; ids: { id: number; hash: string }[] }
async function spaceAdvice(): Promise<SpaceItem[]> {
  const rows = db.prepare(`SELECT d.torrent_id, d.info_hash, r.series, r.series_id FROM downloads d JOIN releases r ON r.torrent_id = d.torrent_id
    WHERE d.state = 'active' AND r.series_id IS NOT NULL`).all() as any[]
  const out = new Map<string, SpaceItem>()
  const all = await engineByHash()
  for (const r of rows) {
    const t = all.get(r.info_hash.toLowerCase())
    if (!t || unsettled(t) || ((t.amount_left ?? 0) > 0 && !trimmedPackWhole(r.torrent_id))) continue
    const k = whyKept(t, r.torrent_id)
    if (removalBlocked(t, r.torrent_id)) continue // the seeding goal holds here as everywhere (and "downloaded 0" is not "owes nothing")
    if (pendingViewers(r.torrent_id).length) continue // somebody is partway through it
    const tier = k.notWatched.length ? 'seeded' : 'watched'
    const key = `${r.series_id}:${tier}`
    const it = out.get(key) ?? out.set(key, { seriesId: r.series_id, name: r.series, tier, bytes: 0, episodes: 0, waiting: [], ids: [] }).get(key)!
    it.bytes += Number(t.size ?? t.total_size ?? 0); it.episodes++; it.ids.push({ id: r.torrent_id, hash: r.info_hash })
    for (const n of k.notWatched) if (!it.waiting.includes(n)) it.waiting.push(n)
  }
  return [...out.values()].filter((x) => x.bytes > 0).sort((a, b) => (a.tier === b.tier ? b.bytes - a.bytes : a.tier === 'watched' ? -1 : 1))
}
/** Freeing space is for grown-ups: an admin, or anyone allowed TV-MA. */
const mayFree = (u: any) => !!u?.is_admin || (Array.isArray(u?.allowed) ? u.allowed.includes('TV-MA') : u?.allowed === null)

app.get('/api/space/advice', auth, async (req) => {
  const need = Math.max(0, Number((req.query as any).need) || 0)
  // Only shows this person may see (a child was shown the titles of shows its rating keeps from it), and who is still to
  // watch them only for someone who could act on it: everyone else is told to ask a grown-up, and needs no names for that.
  const canFree = mayFree(req.user)
  const list = (await spaceAdvice()).filter((x) => canViewSeries(req.user, x.seriesId))
  return { space: spaceNow(), need, canFree, shows: list.slice(0, 6).map(({ ids, waiting, ...x }) => ({ ...x, waiting: canFree ? waiting : [] })) }
})
app.post('/api/space/free', auth, async (req) => {
  if (!mayFree(req.user)) throw Object.assign(new Error('Ask a grown-up to free up some space.'), { statusCode: 403 })
  const { seriesId, tier } = (req.body ?? {}) as { seriesId?: number; tier?: string }
  const it = (await spaceAdvice()).find((x) => x.seriesId === Number(seriesId) && x.tier === tier && canViewSeries(req.user, x.seriesId))
  if (!it) throw Object.assign(new Error('That can’t be removed right now.'), { statusCode: 409 })
  let removed = 0, freed = 0
  for (const { id, hash } of it.ids) {
    try { await removeDownload(id, hash, `freed for space by ${req.user!.name}`); removed++ } catch (e: any) { console.warn(`[space] ${id}: ${e?.message ?? e}`) }
  }
  if (removed) freed = Math.round(it.bytes * removed / it.ids.length)
  if (!removed) throw Object.assign(new Error('Nothing could be removed just now.'), { statusCode: 409 })
  return { removed, freed, space: spaceNow() }
})

/** What each season (and the whole show) would take, and how much room the server has: the Download sheet's sizes and its space warning. */
app.get('/api/series/:id/download-plan', auth, async (req) => {
  const id = Number((req.params as any).id)
  if (!canViewSeries(req.user, id)) throw notFound()
  const plan = downloadPlan(id, req.user!.id)
  return { episodes: plan.episodes, bytes: plan.bytes, seasons: plan.seasons, space: spaceNow() }
})

/**
 * "Download": put the episodes that can be played on the server's disk now, for this person, instead of one at a time as they are
 * watched -- the whole show, one season (`season`), or one episode (`season` and `label`). One start per torrent, one after the
 * other so BTN and the disk are not hit all at once. The whole request is checked against the room there is BEFORE anything
 * starts: it used to answer "ok" and then have each torrent refused, one by one, in the log, with the page saying "Downloading".
 * Answers at once with what will be queued; it carries on behind.
 */
// Admins only: a whole season (or show) on the server's disk is a call about space, not something a kid's profile makes.
app.post('/api/series/:id/download-all', { preHandler: requireAdmin }, async (req) => {
  const id = Number((req.params as any).id)
  if (!canViewSeries(req.user, id)) throw notFound()
  await Promise.race([ensurePackFiles(id), new Promise((r) => setTimeout(r, 4000))])
  const uid = req.user!.id
  // With a "season" in the body (null for a show with no seasons) only that season is fetched; without one, every season.
  const body = (req.body ?? {}) as { season?: number | null; label?: string }
  const plan = downloadPlan(id, uid, body)
  const sp = spaceNow()
  if (sp && plan.bytes > 0 && plan.bytes > sp.room)
    throw Object.assign(new Error(sp.room <= 0
      ? 'The server is out of storage right now, so this can’t start. Ask the person who runs Flix to free up some space.'
      : `Not enough room: this needs about ${niceGb(plan.bytes)}. The server has ${niceGb(sp.free)} free but keeps ${niceGb(sp.floor)} of it empty as a safety margin, so about ${niceGb(sp.room)} is left for downloads. Choose less, or ask the person who runs Flix to free up some space.`), { statusCode: 507, space: true, need: plan.bytes })
  const { todo, episodes } = plan
  void (async () => {
    for (const [torrentId, e] of todo) {
      try { await startPlayback(uid, torrentId, undefined, { episodeLabel: e.isPack && e.episode === null ? undefined : e.label }) } // an explicit request, so it is held like a pressed Play, not lapsed like an automatic one
      catch (err: any) { if (err.message !== 'already finished') console.log(`[download-all] ${id}: ${err.message}`) }
    }
  })()
  return { ok: true, episodes, torrents: todo.size, bytes: plan.bytes }
})

/**
 * The player has just put the "Up next" box on screen: get that episode's bytes moving and its first piece made now, so
 * the handover at the end of the credits is a cut instead of a wait. Measured on the box, a cold episode spends about
 * 12 s in its first probe waiting for bytes that have not arrived yet; warmed a minute ahead, the same play answers in a
 * fraction of a second. Answers at once and carries on behind: the player is showing a countdown and must not wait.
 */
async function warmNextEpisode(userId: number, seriesId: number, season: number | null, label: string) {
  const eps = buildEpisodes(seriesId, userId)
  const i = eps.findIndex((e) => e.season === season && e.label === label)
  const next = i < 0 ? undefined : eps.slice(i + 1).find((e) => e.available)
  if (!next) return
  // The fetch itself, exactly as at 60% of the episode: idempotent, and held to the automatic-download limits.
  if (!(await autoFetch(userId, next, 'up next, warming the first piece'))) return
  const r = await startPlayback(userId, next.torrentId, undefined, { episodeLabel: next.isPack && next.episode === null ? undefined : next.label, auto: true })
  const fi = await fileInfo(r.torrentId, r.fileIndex).catch(() => null)
  const complete = (fi?.file.progress ?? 0) >= 1
  const p = await probe(r.torrentId, r.fileIndex, { complete, source: fi ? join(fi.layout.savePath, fi.file.name) : undefined, savePath: fi?.layout.savePath })
  // The same choice /info makes, in the same order. Bytes that can be served as they are need nothing done to them.
  if (p.direct) return
  // A finished file that will play as a playlist: read where its keyframes are now (a read of the file, no decoding), so
  // the playlist is whole and seekable the moment the countdown ends instead of after that read.
  if (fi && fi.file.progress >= 1) {
    await keyframes(r.torrentId, r.fileIndex, join(fi.layout.savePath, fi.file.name))
    await prebuildHead(r.torrentId, r.fileIndex) // and its opening, if it was not cut at 60% already
  }
}

app.post('/api/warm', auth, async (req) => {
  const b = req.body as any
  const seriesId = Number(b?.seriesId)
  if (!Number.isInteger(seriesId) || !canViewSeries(req.user, seriesId)) return { ok: false }
  void warmNextEpisode(req.user!.id, seriesId, b.season ?? null, String(b.label ?? '')).catch((e) => console.log(`[warm] ${e.message}`))
  return { ok: true }
})

app.get('/api/stream/:t/:f/status', guarded, async (req) => {
  const { t, f } = req.params as any
  const s = (await bufferStatus(+t, +f)) ?? { error: 'not ready' }
  // The next episode of a pack is lined up from here because this is the only place that sees, while a person watches,
  // how much of THIS file is actually on disk. Fire and forget: it never holds up the status the player asked for.
  if (!('error' in s)) void enableNextFile(+t, +f).catch(() => {})
  // The same poll says something is playing, which is what slows the downloads down (pace.ts). Fire and forget as well.
  void setWatching(true, `${t}:${f}`).catch(() => {})
  // A cold play is handed pieces as ffmpeg cuts them, and the player gives up on a slow one long before the box has stopped
  // working (2026-11-05 13:44:46: Try again two seconds after a recovery). How far the pieces have got says whether waiting
  // is worth it: the player reads this before spending its last retry.
  return 'error' in s ? s : { ...s, hls: hlsBuild(+t, +f), duration: knownDuration(+t, +f) }
})

/**
 * The player was closed, or moved to another size: drop the converted copy it was watching. With a `url` -- the playlist
 * it just left -- that one rendition goes at once; without one, everything for the file goes after the usual grace
 * period. The grace is right for closing the player and wrong for a swap: a job inside it still counts as live, so the
 * next size started over the box's cap (2026-11-04 14:53:55: cap 1, running 3) and starved for the rest of the episode.
 */
app.post('/api/stream/:t/:f/stop', guarded, async (req) => {
  const { t, f } = req.params as any
  const m = /\/hls(?:-a\/(\d+)|-x\/(\d+)|-q\/(\d+)\/(\d+))?\//.exec(String((req.body as any)?.url ?? ''))
  if (m) {
    const audio = Number(m[1] ?? m[2] ?? m[4] ?? 0)
    const maxH = Number(m[3] ?? 0)
    const encode = !!(m[2] || m[3])
    // Only a CONVERTED cut is dropped at once: it is the one that costs the box a whole CPU core and its reread of the
    // file, and it is the one that holds the slot while the size being asked for is built. A copied picture is cheap and
    // is the fallback a viewer steps back up to, so it keeps the ordinary grace -- dropping it made that step back a
    // rebuild, and a rebuild takes longer than hls.js will retry for (seen on the box, 2026-11-04 15:16:26).
    if (encode && dropHls(+t, +f, audio, false, true, maxH)) return { ok: true, dropped: true }
  }
  releaseHls(+t, +f)
  return { ok: true }
})

// The box's own lateness, which the player asks for before it blames the line: a stall while a segment was still being
// made says nothing about the connection, and stepping the picture down for it starts another encoder on the same cores.
app.get('/api/stream/:t/:f/late', guarded, async (req) => {
  const { t, f } = req.params as any
  const within = Number((req.query as any).within)
  return hlsLateness(+t, +f, Number.isFinite(within) && within > 0 ? Math.min(120_000, Math.max(5_000, within)) : 45_000)
})

const audioIdx = (v: unknown) => { const n = Number(v ?? 0); return Number.isInteger(n) && n >= 0 && n < 32 ? n : 0 }
/** The track for the sound language the player prefers ("al" on /info when it names no track), by the player's own rule
    (pickAudio in public/player.js): 0 when the first track is that language or none is, never a commentary. Without it the
    player threw the first answer away, and any conversion it started, for every file whose first track is another language. */
const AUDIO_LANG: Record<string, string> = { en: 'eng', english: 'eng', ja: 'jpn', japanese: 'jpn', jp: 'jpn', es: 'spa', spanish: 'spa', fr: 'fre', fra: 'fre', french: 'fre', de: 'ger', deu: 'ger', german: 'ger', it: 'ita', ko: 'kor', kr: 'kor', zh: 'chi', zho: 'chi', pt: 'por', ru: 'rus' }
const audioLang = (l: unknown) => { const k = String(l ?? '').toLowerCase(); return AUDIO_LANG[k] || k }
export function preferredAudio(tracks: { lang: string; label: string; default: boolean }[] | undefined, want: unknown): number {
  if (!tracks?.length || !want || audioLang(tracks[0].lang) === audioLang(want)) return 0
  const ok = tracks.filter((t) => audioLang(t.lang) === audioLang(want) && !/commentary/i.test(t.label || ''))
  const t = ok.find((x) => x.default) || ok[0]
  return t ? tracks.indexOf(t) : 0
}

/**
 * Said instead of starting an encoder. Flix plays files as they are, and a box the family is watching must never have ffmpeg
 * working on a play: a conversion here would take every core the player needs to serve the bytes.
 */
const CONVERT_OFF = 'This file would need converting, and converting is turned off. Flix plays files as they are.'
/**
 * What /info tells the player about where the recap, intro and credits are, and where the credits answer came from.
 * TheIntroDB first (introdb.ts: marked by people, so it is the one to trust). Only for an episode nobody has marked there
 * does Flix fall back on its own guesses: 'print' (the sound this episode shares with others of its season, segments.ts:
 * the closing theme itself), else 'black' (a black card with silence, credits.ts). The player trusts TheIntroDB and 'print'
 * enough to start its countdown with the credits; 'black' only to offer the next episode.
 */
function markers(t: number, f: number, duration: number) {
  const idb = introDbFor(t, f, duration)
  const seg = segmentsFor(t, f, duration)
  const intro = idb?.intro ?? seg.intro
  const recap = idb?.recap ?? null
  if (idb?.creditsAt != null) return { creditsAt: idb.creditsAt, creditsFrom: 'introdb', intro, recap }
  const black = seg.creditsAt == null ? blackCredits(t, f, duration) : null
  return { creditsAt: seg.creditsAt ?? black, creditsFrom: seg.creditsAt != null ? 'print' : black != null ? 'black' : null, intro, recap }
}

/** The size a file is called by (1080p, 720p...), not its raw height: a 1920x800 film is 1080p, not "800p". From the width as
    well, since a letterboxed or cropped picture is short for its class. Null when the probe has no picture size. */
export function nominalHeight(w?: number, h?: number): number | null {
  if (!h) return null
  const e = Math.max(h, w ? Math.round((w * 9) / 16) : 0)
  return [2160, 1440, 1080, 720, 576, 480].find((r) => e >= r * 0.9) ?? h
}
app.get('/api/stream/:t/:f/info', guarded, async (req, reply) => {
  const t0 = Date.now()
  const { t, f } = req.params as any
  let a = audioIdx((req.query as any).a)
  // What the player says it can decode ("cv", from canPlayType in the browser) and no guess from the box: only the device
  // knows whether the screen behind it has an HEVC or AV1 decoder. Absent, the box's own list decides.
  const can = new Set(String((req.query as any).cv ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  const fi = await fileInfo(+t, +f)
  const complete = (fi?.file.progress ?? 0) >= 1
  const source = fi ? join(fi.layout.savePath, fi.file.name) : undefined
  const p = await probe(+t, +f, { complete, source, savePath: fi?.layout.savePath })
  if ((req.query as any).a == null) a = preferredAudio(p.audio, (req.query as any).al)
  // TheIntroDB is asked now (once per file, then kept), while the rest of this answer is put together; markers() below
  // reads what it said. A slow answer never holds the play for more than a couple of seconds.
  const introDb = lookupIntroDb(+t, +f, fi?.file.name ?? null, p.duration ?? 0).catch(() => {})
  // A play has begun: from here the box belongs to it, and any copy running in the background for something else stands
  // down (see beginPlayback). Nothing is refused here -- a play outranks every other job there is.
  beginPlayback(+t, +f)
  // The smaller sizes worth offering (only ones below the picture's own), and the one the player asked for ("q"): a phone on
  // a slow connection, by its own choice or because its Auto setting saw the picture keep stalling. A size is a conversion,
  // so it skips the direct play and the repack below.
  const qualities = Object.keys(QUALITIES).map(Number).filter((h) => (p.height ?? 0) > h).sort((x, y) => y - x)
  const q = qualities.includes(qualityOf((req.query as any).q)) ? qualityOf((req.query as any).q) : 0
  // The picture and container it takes, AND sound it can decode. Dropping the second half in 0.3.48 served raw bytes for
  // any MKV whose audio was E-AC-3 — the commonest WEB-DL there is — and the episode played silently.
  // "x=1": this device has already tried to decode the file as it is and could not (PIPELINE_ERROR_DECODE in the log, the
  // same error twice and then a dead episode). Asking again for the same bytes can only fail again, so the picture is
  // converted -- direct play, the repack and a copied picture are all skipped.
  const force = (req.query as any).x === '1'
  const direct = !q && !force && directPlay(p, can) && audioDirect(p, can) && a === 0 // another audio track needs a repack, which is only done for the first one
  const base = `/api/stream/${t}/${f}`
  const token = tvToken(req.user!.id)
  // CC is one switch for one subtitle: the best English one in the file or beside it, else one from the web
  // (OpenSubtitles). Never a list to choose from, so this is at most one entry.
  const local = [...p.subs.map((s) => ({ n: s.n as number | string, lang: s.lang, label: s.label, forced: s.forced, default: s.default, url: `${base}/subs/${s.n}.vtt`, sync: `embedded:${s.n}` })), ...(await externalSubs(+t, +f, base))]
  // The web is asked while the playlist is being made ready, not before it, and a site that is slow to answer never holds the
  // play for more than a few seconds: it is remembered when it does come, for the next time this episode is opened.
  const mine = bestEnglishSub(local)
  const online = mine ? null : Promise.race([onlineSubFor(+t, +f, base).catch(() => undefined), new Promise<undefined>((r) => { setTimeout(() => r(undefined), 4000).unref() })])
  // `sync` is the name this subtitle is filed under (see subsync.ts) and `offset` the nudge a person has given it, so the
  // player can offer the +/- control already knowing what it says without asking the server a second question.
  const subsList = async () => { const cc = mine ?? (await online); return cc ? [{ ...cc, offset: manualOffset(+t, +f, cc.sync) }] : [] }
  const copyFor = copyPictureFor(p, can)
  // How this play was decided, written once per ask: the file as the box sees it, what the player said it decodes, and which
  // way it went -- the line that turns "it would not play on the TV" into a codec, a profile and a choice.
  const chose = (mode: string, extra: Record<string, unknown> = {}) => diag('play', 'chose how to play', {
    torrent: +t, file: +f, user: req.user!.id, mode, ...extra, a, q, force, complete,
    video: p.videoCodec ?? null, audio: p.audioCodec ?? null, audioTrack: p.audio?.[a]?.lang ?? null, channels: p.audio?.[a]?.channels ?? null, container: p.container ?? null, height: p.height ?? null, pixFmt: p.pixFmt ?? null,
    tenBit: !!p.tenBit, hdr: p.hdr, fps: p.fps ?? null, kbps: p.srcBitrate ? Math.round(p.srcBitrate / 1000) : null,
    can: [...can].join(','), directOk: directPlay(p, can), audioOk: audioDirect(p, can), copyOk: !!copyFor, ms: Date.now() - t0,
  })
  // The one-MP4 repack of a finished episode (picture copied, sound in AAC) is used when it is already there.
  const remux = !direct && !q && !force && a === 0 && copyFor
    ? !!offlineReadyPath(+t, +f)
    : false
  if (!direct && !remux) {
    // 0.3.56: nothing is refused any more. Only copies that play as they are get downloaded, so this is the exception, and
    // when it happens it simply plays: the picture COPIED where this player decodes it (the sound is all that is
    // converted -- E-AC-3, every AMZN WEB-DL there is) and converted on the CPU where it does not (HEVC on a player
    // without a decoder, 10-bit H.264). Either way the playlist is whole from the start, so the episode can be seeked
    // anywhere at once: a copied picture is cut on the file's own keyframes once the file is complete.
    const encode = !copyFor || q > 0 || force
    const seg = q ? `hls-q/${q}/${a}` : encode ? `hls-x/${a}` : a ? `hls-a/${a}` : 'hls'
    // Made here, not on the playlist's first request, so the keyframe read (a few seconds, once per file) happens while
    // the player shows its wait, rather than inside a request the player gives up on after ten.
    try { await ensureHls(+t, +f, p, a, false, { complete, source, encode, maxHeight: q }) } catch (e: any) {
      diag('play', 'could not set up the playlist', { torrent: +t, file: +f, seg, encode, ...errInfo(e) }, 'error')
      throw Object.assign(new Error(e.message), { statusCode: 503 })
    }
    notePlayOpen(+t, +f, a, false, encode, q) // the first minute of pieces has the drive to itself (see warming)
    chose('hls', { seg, encode, why: force ? 'device could not decode it' : q ? `smaller size ${q}p` : encode ? 'picture must be converted' : 'sound must be converted' })
    await introDb
    const ht = `/api/tv/${token}/${t}/${f}/${seg}`
    const mt = 'application/vnd.apple.mpegurl'
    return {
      mode: 'hls', url: `${base}/${seg}/index.m3u8`, tvUrl: `${ht}/index.m3u8`, tvType: mt, seekable: complete || encode, converting: encode,
      duration: p.duration, audioIndex: a, hdr: p.hdr, hdrUrl: null, hdrTvUrl: null,
      ...markers(+t, +f, p.duration ?? 0), audio: p.audio, chapters: p.chapters, subs: await subsList(), quality: q || null, qualities, source: nominalHeight(p.width, p.height),
    }
  }
  const path = direct ? 'raw' : 'offline/file'
  chose(direct ? 'direct' : 'file', { why: direct ? 'plays as it is' : 'the repacked file is ready' })
  // A TV has no cookie, so it gets a link with a signed token in the path instead. A finished episode goes
  // to it as one file served by byte range -- the plain MP4 as it is, anything else as the repacked MP4 -- because only a
  // file carries its whole length at once. A direct file still arriving is served as raw bytes as it always was.
  const tv = `/api/tv/${token}/${t}/${f}/${path}`
  // What the receiver must be told the link is, since it decides how to play it from this alone.
  const tvType = direct ? await rawType(+t, +f) : 'video/mp4'
  await introDb
  return {
    mode: direct ? 'direct' : 'file', url: `${base}/${path}`, tvUrl: tv, tvType, seekable: true,
    // Direct only because the device said it takes this sound (AC-3 / E-AC-3 in "cv", which only the TV app's own player
    // sends): no browser decodes it, so the app must play it with that player, not the page's <video>.
    native: direct && !audioDirect(p),
    duration: p.duration, audioIndex: a, hdr: p.hdr,
    // The HDR playlist went with the other conversions. An HDR episode is repacked with its picture copied and its colour
    // tags kept, and the player falls back to that file when there is no hdrUrl.
    hdrUrl: null, hdrTvUrl: null,
    // Where the recap, intro and credits are: TheIntroDB's answer, else what was measured in the background after the file
    // finished downloading (see planExtras); null when neither has one, and the player then estimates the credits.
    ...markers(+t, +f, p.duration ?? 0),
    audio: p.audio, chapters: p.chapters,
    subs: await subsList(), quality: null, qualities, source: nominalHeight(p.width, p.height),
  }
})

/** The episode as the subtitle sites are asked for it; null for a file with no season and episode in its name. */
async function onlineQuery(t: number, f: number) {
  const fi = await fileInfo(t, f).catch(() => null)
  const name = fi?.file.name.split('/').pop() ?? ''
  const tag = fi ? parseEpisodeTag(name) : null
  return fi && tag ? { series: fi.rel.series, season: tag.season, episode: tag.episode, imdb: (fi.rel as any).imdb_id ?? null, release: name } : null
}

/** One English subtitle from the web, when any site has one. Which of them is used is settled when it is first loaded (osubs/best). */
async function onlineSubFor(t: number, f: number, base: string) {
  const q = await onlineQuery(t, f)
  const subs = q ? await findOnlineSubs(q).catch(() => []) : []
  return subs.length ? { n: 'o' as number | string, lang: 'eng', label: 'English', forced: false, default: false, url: `${base}/osubs/best.vtt`, sync: 'online:eng' } : undefined
}

/**
 * A subtitle as it should be served: shifted if it has been measured against the sound, by whatever the person watching nudged
 * it, or both, and as it is otherwise. x-flix-sync tells the player where things stand, the way x-flix-complete does for a
 * file still arriving: "done" (measured, nothing more to wait for), "pending" (a measurement was just started or is running,
 * ask again in a little while) or "wait" (the video is not whole yet, so there is nothing to measure against). x-flix-sub-offset
 * carries the person's own nudge back, so the player shows the number it set without asking for it separately. The request
 * never waits for the measurement. Needs the whole video and the whole subtitle, and `vtt` is the unshifted text.
 *
 * A row the current fitter would not have made -- an older version's, or one that was never sure -- is measured again here
 * rather than only when there is none at all. The old numbers are served meanwhile, so the worst case is that a subtitle
 * sounds as it always did until the new answer arrives.
 */
function syncedVtt(reply: any, t: number, f: number, key: string, vtt: string, whole: { source: string; duration: number } | null): string {
  const row = syncRow(t, f, key)
  const shift = shiftFor(t, f, key)
  const settled = !!row && !needsMeasure(row)
  // The measurement decodes the whole sound track, a second read of the whole file: not while the play's first pieces are
  // being cut from that same drive. "pending" brings the player back in 15 s, and it is started then (see warming).
  if (whole && !settled && !warming(t, f)) startSync(t, f, key, whole.source, whole.duration, vtt)
  reply.header('x-flix-sync', settled ? 'done' : whole ? 'pending' : 'wait')
  reply.header('x-flix-sub-offset', String(shift.manual))
  return shiftVtt(vtt, shift.offsetMs, shift.scale)
}

app.get('/api/stream/:t/:f/osubs/best.vtt', guarded, async (req, reply) => {
  const { t, f } = req.params as any
  const q = await onlineQuery(+t, +f)
  const vtt = q ? await bestOnlineSubVtt(q).catch(() => null) : null
  if (vtt == null) return reply.code(404).send({ error: 'subtitle unavailable' })
  const fi = await fileInfo(+t, +f)
  const p = fi && fi.file.progress >= 1 ? await probe(+t, +f, { complete: true, source: join(fi.layout.savePath, fi.file.name), savePath: fi.layout.savePath }) : null
  const whole = fi && p?.duration ? { source: join(fi.layout.savePath, fi.file.name), duration: p.duration } : null
  return reply.type('text/vtt; charset=utf-8').header('cache-control', 'no-store').header('x-flix-complete', '1').send(syncedVtt(reply, +t, +f, 'online:eng', vtt, whole))
})

/** Subtitle files shipped beside the video (".srt" etc.): in a season pack only the ones for this episode. Needs the file fully downloaded to be read. */
async function externalSubs(t: number, f: number, base: string) {
  const fi = await fileInfo(t, f).catch(() => null)
  if (!fi) return []
  const mine = parseEpisodeTag(fi.file.name.split('/').pop()!)
  return fi.layout.files.filter((x) => SUBFILE.test(x.name)).filter((x) => {
    if (!fi.rel.is_pack) return true
    const tag = parseEpisodeTag(x.name.split('/').pop()!) ?? parseEpisodeTag(x.name)
    return !!mine && !!tag && tag.season === mine.season && mine.episode >= tag.episode && mine.episode <= tag.episodeEnd
  }).map((x) => { const g = guessSubLang(x.name); return { n: `x${x.index}`, lang: g.lang, label: g.label, forced: g.forced, default: false, url: `${base}/xsubs/${x.index}.vtt`, sync: `file:${x.name}` } })
}

app.get('/api/stream/:t/:f/xsubs/:file', guarded, async (req, reply) => {
  const { t, f, file } = req.params as any
  const m = /^(\d{1,4})\.vtt$/.exec(file)
  const fi = m ? await fileInfo(+t, +f) : null
  const sub = fi?.layout.files.find((x) => x.index === Number(m![1]) && SUBFILE.test(x.name))
  if (!fi || !sub) return reply.code(404).send({ error: 'no such subtitle' })
  const ready = sub.progress >= 1
  reply.type('text/vtt; charset=utf-8').header('cache-control', 'no-store').header('x-flix-complete', ready ? '1' : '0')
  if (!ready) return 'WEBVTT\n\n'
  const vtt = await fileSubtitleVtt(join(fi.layout.savePath, sub.name))
  const p = fi.file.progress >= 1 ? await probe(+t, +f, { complete: true, source: join(fi.layout.savePath, fi.file.name), savePath: fi.layout.savePath }) : null
  return syncedVtt(reply, +t, +f, `file:${sub.name}`, vtt, p?.duration ? { source: join(fi.layout.savePath, fi.file.name), duration: p.duration } : null)
})

/** An embedded text subtitle as WebVTT. While the file is still arriving it covers what has arrived; x-flix-complete says when to stop asking. */
app.get('/api/stream/:t/:f/subs/:file', guarded, async (req, reply) => {
  const { t, f, file } = req.params as any
  const m = /^(\d{1,2})\.vtt$/.exec(file)
  if (!m) return reply.code(404).send({ error: 'no such subtitle' })
  const fi = await fileInfo(+t, +f)
  const p = await probe(+t, +f, fi ? { complete: fi.file.progress >= 1, source: join(fi.layout.savePath, fi.file.name), savePath: fi.layout.savePath } : {})
  if (!fi || !p.subs.some((s) => s.n === +m[1])) return reply.code(404).send({ error: 'no such subtitle' })
  // Reading a track out of a whole file is a read of the whole file. One already read out is on disk and costs nothing;
  // one that is not waits until the play's first minute of pieces is cut, so the picture is not fighting it for the drive.
  if (fi.file.progress >= 1 && !existsSync(subtitleCachePath(+t, +f, +m[1]))) {
    let gone = false
    req.raw.on('close', () => { gone = true })
    const waitFrom = Date.now()
    while (!gone && warming(+t, +f)) await new Promise((r) => setTimeout(r, 500))
    if (gone) return reply.code(499).send()
    if (Date.now() - waitFrom > 1000) diag('play', 'read the subtitle out after the first pieces', { torrent: +t, file: +f, track: +m[1], heldMs: Date.now() - waitFrom })
  }
  const { vtt, complete } = await subtitleVtt(+t, +f, +m[1], fi.file.progress, p.duration ?? 0, join(fi.layout.savePath, fi.file.name), false, true)
  reply.type('text/vtt; charset=utf-8').header('cache-control', 'no-store').header('x-flix-complete', complete ? '1' : '0')
  return syncedVtt(reply, +t, +f, `embedded:${m[1]}`, vtt, complete && p.duration ? { source: join(fi.layout.savePath, fi.file.name), duration: p.duration } : null)
})

/**
 * The nudge in the player: the person watching says the subtitles are early or late and by how much. Kept apart from the
 * measurement (see subsync.ts) so measuring the same subtitle again cannot throw the correction away, and takes effect on the
 * next VTT the player asks for. Zero is the reset: the row goes, and the measurement speaks for itself again. Only an offset
 * is accepted -- drift is a property of the cut and the measurement's business, not something a browser may set.
 */
app.post('/api/sub/offset', guarded, async (req, reply) => {
  const ask = offsetAsk(req.body)
  if (typeof ask === 'string') return reply.code(400).send({ error: ask })
  setManualOffset(ask.t, ask.f, ask.key, ask.offsetMs)
  const shift = shiftFor(ask.t, ask.f, ask.key)
  return { offsetMs: shift.manual, applied: shift.offsetMs, measured: shift.measured }
})

// ---- downloads to a device ----------------------------------------------------
/**
 * The pictures above the seek bar: one still sheet per finished episode, cut in the background, cropped by the player.
 * Both answer 404 when there is no sheet -- content that is still arriving, or a file that finished a moment ago and whose
 * sheet is still being cut -- and the player then draws the plain bar with no picture and no reflow.
 */
app.get('/api/stream/:t/:f/sprite', guarded, async (req, reply) => {
  const { t, f } = req.params as any
  const m = spriteMeta(+t, +f)
  if (!m) return reply.code(404).send({ error: 'No pictures for this episode' })
  return reply.type('image/jpeg').header('cache-control', 'private, max-age=604800').send(createReadStream(spritePath(+t, +f)))
})
app.get('/api/stream/:t/:f/sprite/meta', guarded, async (req, reply) => {
  const { t, f } = req.params as any
  const m = spriteMeta(+t, +f)
  if (!m) return reply.code(404).send({ error: 'No pictures for this episode' })
  return reply.header('cache-control', 'private, max-age=300').send(m)
})

/**
 * Make one episode ready to save on a device for watching offline: a single MP4, 1080p at most. It can only be made from a file that
 * has finished downloading here, so until then this says how far along it is. Asking again is how the device waits.
 */
app.get('/api/stream/:t/:f/offline', guarded, async (req) => {
  const { t, f } = req.params as any
  const fi = await fileInfo(+t, +f)
  if (!fi) throw notFound('That video is not downloading')
  if (fi.file.progress < 1) return { state: 'waiting', progress: fi.file.progress }
  const source = join(fi.layout.savePath, fi.file.name)
  const r = await offlineCopy(+t, +f, await probe(+t, +f, { complete: true, source, savePath: fi.layout.savePath }), source)
  return r.state === 'ready' ? { state: 'ready', size: r.size } : r
})

const offlineFileHandler = async (req: any, reply: any) => {
  const { t, f } = req.params as any
  const fi = await fileInfo(+t, +f)
  if (!fi || fi.file.progress < 1) return reply.code(409).send({ error: 'Not ready yet' })
  const source = join(fi.layout.savePath, fi.file.name)
  const r = await offlineCopy(+t, +f, await probe(+t, +f, { complete: true, source, savePath: fi.layout.savePath }), source)
  if (r.state !== 'ready') return reply.code(409).send({ error: 'Not ready yet' })
  let start = 0, end = r.size - 1
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '')
  if (m) {
    if (m[1] === '' && m[2] !== '') start = Math.max(0, r.size - Number(m[2])); else { start = Number(m[1] || 0); if (m[2]) end = Math.min(r.size - 1, Number(m[2])) }
    if (start > end || start >= r.size) return reply.code(416).header('content-range', `bytes */${r.size}`).send()
    reply.code(206).header('content-range', `bytes ${start}-${end}/${r.size}`)
  }
  return reply.header('accept-ranges', 'bytes').header('content-length', end - start + 1).header('cache-control', 'no-store').type(r.type).send(createReadStream(r.path, { start, end }))
}
/** The container's own type, so a receiver is told video/mp4 for an MP4 rather than being left to guess. */
async function rawType(t: number, f: number) {
  const fi = await fileInfo(t, f).catch(() => null)
  const ext = String(fi?.file.name.split('.').pop() ?? 'mp4').toLowerCase()
  return MIME[ext] ?? 'video/mp4'
}

const MIME: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska' }

async function rawHandler(req: any, reply: any) {
  const { t, f } = req.params as any
  const fi = await fileInfo(+t, +f)
  if (!fi) return reply.code(404).send({ error: 'Not downloading' })
  const size = fi.file.size
  const ext = fi.file.name.split('.').pop()!.toLowerCase()
  let start = 0, end = size - 1
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '')
  if (m) {
    if (m[1] === '' && m[2] !== '') { start = Math.max(0, size - Number(m[2])) } else {
      start = Number(m[1] || 0)
      if (m[2]) end = Math.min(size - 1, Number(m[2]))
    }
    if (start > end || start >= size) return reply.code(416).header('content-range', `bytes */${size}`).send()
    reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`)
  }
  reply.header('accept-ranges', 'bytes').header('content-length', end - start + 1).type(MIME[ext] ?? 'application/octet-stream')
  const ac = new AbortController()
  req.raw.on('close', () => ac.abort())
  // A closed stream is what a hitch looks like from this side: the player gave up on a gap and dropped the connection.
  // Which range it was reading, for how long, and whether it was cut short is the evidence a report can never carry.
  const at = Date.now()
  let sent = 0
  let why = 'eof'
  // For the log alone, so the bytes do not wait for it: a busy engine used to hold up every range the player asked for.
  void qb.info(fi.rel.info_hash).catch(() => null).then((t0) => diag('stream', 'raw open', { torrent: t, file: f, range: `${start}-${end}`, mb: Math.round((end - start + 1) / 1048576), progress: t0 ? Math.round(t0.progress * 100) / 100 : null, dlspeed: t0?.dlspeed ?? null, seeds: t0?.num_seeds ?? null }))
  const stream = readRange(fi.rel.info_hash, fi.layout.savePath, fi.file, start, end, ac.signal)
  stream.on('data', (c: Buffer) => { sent += c.length })
  stream.on('error', (e) => {
    why = ac.signal.aborted ? 'client closed' : `error: ${e.message}`
    if (!ac.signal.aborted) app.log.warn(`stream ${t}/${f}: ${e.message}`)
    reply.raw.destroy()
  })
  reply.raw.on('close', () => {
    const ms = Date.now() - at
    diag('stream', 'raw close', { torrent: t, file: f, sentMb: Math.round(sent / 1048576 * 10) / 10, ms, why })
  })
  return reply.send(stream)
}

/**
 * The playlist routes: a picture copied with its sound converted, or (rarely) a picture converted on the CPU. Both are
 * complete playlists whose pieces are made where the viewer is, so nothing runs ahead of the viewer for long and a seek
 * costs one piece. `encode` is the converted cut asked for by a player that cannot decode the picture as it is, and a
 * height in the path (hls-q) the smaller cut asked for on a slow connection.
 */
async function hlsHandler(req: any, reply: any, hdr = false, encode = false) {
  const { t, f, file } = req.params as any
  const a = audioIdx(req.params.a ?? req.query?.a)
  const maxH = qualityOf(req.params.h)
  if (req.params.h !== undefined && !maxH) return reply.code(400).send({ error: 'bad quality' })
  if (!/^(index\.m3u8|init\.mp4|seg\d{5}\.(ts|m4s))$/.test(file)) return reply.code(400).send({ error: 'bad file' })
  if (hdr) return reply.code(409).send({ error: CONVERT_OFF })
  if (file === 'index.m3u8' || !touchHls(+t, +f, a, false, encode, maxH)) {
    // A TV comes straight here, with no /info before it: this is its play, and it takes the box too.
    beginPlayback(+t, +f)
    const fi = await fileInfo(+t, +f)
    const complete = (fi?.file.progress ?? 0) >= 1
    const p = await probe(+t, +f, { complete, source: fi ? join(fi.layout.savePath, fi.file.name) : undefined, savePath: fi?.layout.savePath })
    try { await ensureHls(+t, +f, p, a, false, { complete, source: fi ? join(fi.layout.savePath, fi.file.name) : undefined, encode, maxHeight: maxH }) } catch (e: any) { return reply.code(503).send({ error: e.message }) }
    // A TV's play opens here rather than at /info. A browser fetches the playlist right after /info, which already said so.
    if (file === 'index.m3u8') notePlayOpen(+t, +f, a, false, encode || maxH > 0, maxH, true)
  }
  const type = file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : file.endsWith('.m4s') || file.endsWith('.mp4') ? 'video/mp4' : 'video/mp2t'
  const list = file === 'index.m3u8' ? vodPlaylist(+t, +f, a, false, encode, maxH) : null
  if (list) return reply.type(type).header('cache-control', 'no-store').send(list)
  const ac = new AbortController()
  req.raw.on('close', () => ac.abort())
  let path: string | null | undefined
  try { path = await vodSegment(+t, +f, file, ac.signal, a, false, encode, maxH) } catch (e: any) { return reply.code(503).send({ error: e.message }) }
  if (path === null) return reply.code(404).send({ error: 'no such segment' })
  path ??= join(jobDir(+t, +f, a, false, encode, maxH), file)
  if (!existsSync(path)) return reply.code(404).send({ error: 'segment not ready' })
  return reply.type(type).header('cache-control', 'no-store').send(createReadStream(path))
}

/** The same video routes twice: with the login cookie, and with a signed token in the path for TVs. */
const tvAuth = async (req: any, reply: any) => {
  const u = userForTvToken(String(req.params?.token ?? ''))
  if (!u) return reply.code(401).send({ error: 'This link has expired' })
  req.user = u
  // A TV's player fetches the playlist and every segment from its own origin, so it needs CORS.
  reply.header('access-control-allow-origin', '*').header('access-control-expose-headers', 'content-length, content-range')
}
// Ranges (and anything else a receiver asks with) need a preflight answered before the media is fetched.
app.options('/api/tv/*', async (_req, reply) =>
  reply.header('access-control-allow-origin', '*').header('access-control-allow-methods', 'GET, HEAD, OPTIONS')
    .header('access-control-allow-headers', 'range, origin, content-type').header('access-control-max-age', '86400').code(204).send())
for (const [prefix, pre] of [['/api/stream', [requireUser, torrentGuard]], ['/api/tv/:token', [tvAuth, torrentGuard]]] as const) {
  app.get(`${prefix}/:t/:f/raw`, { preHandler: pre as any }, rawHandler)
  // The one file of a finished episode, behind the TV's token: a TV fetches it by byte range, which is what
  // gives it the whole episode to seek in. MIME names it, and rawType is declared below with MIME itself.
  app.get(`${prefix}/:t/:f/offline/file`, { preHandler: pre as any }, offlineFileHandler)
  app.get(`${prefix}/:t/:f/hls/:file`, { preHandler: pre as any }, hlsHandler)
  app.get(`${prefix}/:t/:f/hls-a/:a/:file`, { preHandler: pre as any }, hlsHandler)
  app.get(`${prefix}/:t/:f/hls-x/:a/:file`, { preHandler: pre as any }, (req, reply) => hlsHandler(req, reply, false, true))
  app.get(`${prefix}/:t/:f/hls-q/:h/:a/:file`, { preHandler: pre as any }, (req, reply) => hlsHandler(req, reply, false, true))
  app.get(`${prefix}/:t/:f/hdr/:file`, { preHandler: pre as any }, (req, reply) => hlsHandler(req, reply, true))
}

// ---- watch state ------------------------------------------------------------
/** Which episode of a torrent this file is, so the one after it can be lined up (a pack names each file by its own SxxEyy). */
async function lineUpNext(userId: number, torrentId: number, fileIndex: number) {
  const ep = episodeOfFile(userId, torrentId, fileIndex)
  if (!ep) return
  await autoNext(userId, ep.seriesId, ep.season, ep.label, 'next episode, current one is past 60%')
  await headOfNext(userId, ep.seriesId, ep.season, ep.label)
}
/** Which file a watch-state report is about. Anything that is not a whole number matches no row rather than failing the bind. */
const fileRef = (b: any) => {
  const torrentId = Number(b?.torrentId), fileIndex = Number(b?.fileIndex)
  return { torrentId: Number.isInteger(torrentId) ? torrentId : -1, fileIndex: Number.isInteger(fileIndex) ? fileIndex : -1 }
}
/** A position or a length as the player sent it: a finite number of seconds, never negative; anything else is 0. */
const seconds = (v: unknown) => { const n = typeof v === 'number' ? v : Number(v ?? NaN); return Number.isFinite(n) && n > 0 ? n : 0 }
/**
 * Whether a position this far into a file means the episode has been watched. Once the credits have begun: where they
 * are known (markers: the shared closing theme, or a black card in the closing minutes), from there. Otherwise from the
 * closing stretch the player itself takes for the credits (the last 3.5% of the runtime, held between 25 s and a minute).
 * The old flat 92% marked a 45-minute episode watched with 3.6 minutes of story left: stop before the last scene and
 * "Resume" moved on to the next episode. WATCHED_THRESHOLD, when the box sets it, is still obeyed where nothing is known.
 */
function watchedAt(t: number, f: number, position: number, duration: number) {
  if (!(duration > 0)) return false
  if (duration - position <= 3) return true // the end (the reported length and the position rarely agree to the frame)
  const credits = markers(t, f, duration).creditsAt
  if (credits != null) return position >= credits - 2
  if (process.env.WATCHED_THRESHOLD) return config.watchedThreshold < 1 && position / duration >= config.watchedThreshold
  return position >= duration - Math.min(60, Math.max(25, duration * 0.035))
}
app.post('/api/progress', auth, async (req) => {
  const b = (req.body ?? {}) as any
  const { torrentId, fileIndex } = fileRef(b), ended = !!b.ended
  // A player that does not know the length yet reports NaN, which JSON turns into null: stored as it came, that broke the
  // NOT NULL column and the whole report was lost -- the position, and "ended" with it. An unknown number is 0.
  const position = seconds(b.position), duration = seconds(b.duration)
  if (!ended) void setWatching(true, `${torrentId}:${fileIndex}`).catch(() => {}) // a position report is a pulse of playback too
  const frac = duration > 0 ? position / duration : 0
  const done = !!ended || watchedAt(torrentId, fileIndex, position, duration)
  // A length that is not known this time leaves the one already kept alone.
  db.prepare(`UPDATE interests SET position=?, duration = CASE WHEN ? > 0 THEN ? ELSE duration END, updated_at=?, watched_at = CASE WHEN ? THEN COALESCE(watched_at, ?) ELSE watched_at END
    WHERE user_id=? AND torrent_id=? AND file_index=?`).run(position, duration, duration, now(), done ? 1 : 0, now(), req.user!.id, torrentId, fileIndex)
  // The player asks for the next episode itself once it is 60% through, but a client that does not (a TV app, a reloaded
  // tab) must still get it: line it up from here as well. Repeats are dropped inside autoFetch for ten minutes.
  if (!done && frac >= NEXT_EPISODE_AT) void lineUpNext(req.user!.id, torrentId, fileIndex).catch(() => {})
  return { watched: done }
})
app.post('/api/watched', auth, async (req) => {
  const { torrentId, fileIndex } = fileRef(req.body), watched = !!(req.body as any)?.watched
  db.prepare(`UPDATE interests SET watched_at=?, updated_at=? WHERE user_id=? AND torrent_id=? AND file_index=?`)
    .run(watched ? now() : null, now(), req.user!.id, torrentId, fileIndex)
  return { ok: true }
})
/** "I don't need this any more" - stop holding the file for me without marking it watched. */
app.post('/api/release', auth, async (req) => {
  const { torrentId, fileIndex } = fileRef(req.body)
  db.prepare(`UPDATE interests SET released_at=?, updated_at=? WHERE user_id=? AND torrent_id=? AND file_index=?`)
    .run(now(), now(), req.user!.id, torrentId, fileIndex)
  return { ok: true }
})

// ---- admin ------------------------------------------------------------------
const admin = { preHandler: requireAdmin }
app.get('/api/admin/downloads', admin, async () => {
  // series_id, season, episode and the poster are what the finished-seeding view groups by (see seeding-groups.ts): one row
  // per show, its seasons under it, the torrents under those. They are sent, not worked out on the page, so the grouping and
  // the rule about what may be deleted live in one place that the tests can reach.
  const rows = db.prepare(`SELECT d.torrent_id, d.info_hash, d.state, d.added_at, d.removed_at, d.remove_reason, d.origin, d.leaving_at, d.remove_when_seeded,
      r.series, r.series_id, r.season, r.episode, r.episode_end, r.label, r.group_name, r.resolution, r.is_pack, r.series_poster AS poster
    FROM downloads d JOIN releases r ON r.torrent_id = d.torrent_id
    WHERE d.state = 'active' OR d.torrent_id IN (SELECT torrent_id FROM downloads WHERE state != 'active' ORDER BY COALESCE(removed_at, added_at) DESC LIMIT 100)
    ORDER BY d.added_at DESC`).all() as any[]
  // Every download still on the server is listed, however old: a flat "newest 200" counted removed ones too, so once enough
  // single episodes had come and gone an older show that was still on disk (and fully watched) dropped off this page.
  // One torrent at a time made this the slowest call behind a menu: up to 200 round-trips to the engine, each waiting for the
  // one before it, and Settings (and its 15-second refresh) waits for all of them. The engine is asked about them all in one
  // go, and only a season pack's files are asked for one by one, a few at once, order kept.
  const live = await engineByHash()
  const one = async (d: any) => {
    if (d.state !== 'active') return d
    const t = live.get(d.info_hash.toLowerCase()) ?? (process.env.QB_STUB ? { hash: d.info_hash, name: d.label ?? '', progress: 0.6, total_size: 8e9, size: 4.8e9, uploaded: 5e9, downloaded: 4.8e9, ratio: 0.6, seeding_time: 3600, dlspeed: 0, upspeed: 0, num_seeds: 12, num_leechs: 3, state: 'stalledUP', eta: 0, amount_left: 3.2e9, save_path: '/downloads', added_on: 0 } : await engine.info(d.info_hash))
    if (!t) return { ...d, missing: true }
    const k = whyKept(t, d.torrent_id)
    // What this download is FOR, not what the pack would be if it were pulled whole: a 38 GB season pack with one
    // 6.25 GB episode selected reads as 6.25 GB, which is the disk and the wait the person actually has.
    const w = await wantedBytes(d.torrent_id).catch(() => null)
    return { ...d, progress: w ? w.progress : t.progress, size: w ? w.wanted : t.total_size, held: w ? w.held : t.size * t.progress, total: t.total_size, uploaded: t.uploaded, dlspeed: t.dlspeed, upspeed: t.upspeed, seeds: t.num_seeds, peers: t.num_leechs,
      // A pack with watched episodes taken out is whole (trimmedPackWhole), though the engine counts the edges they took as left.
      engineState: t.state, eta: t.eta ?? null, left: trimmedPackWhole(d.torrent_id) ? 0 : w ? w.left : t.amount_left,
      ratio: k.seed.ratio, seedHours: k.seed.hours, seedMet: k.seed.met, seedNote: seedNote(k.seed), deletable: k.deletable, reasons: k.reasons, waitingFor: k.pending, holders: holdersOf(d.torrent_id), windowPassed: k.windowPassed, notWatched: k.notWatched, watching: pendingViewers(d.torrent_id), ...(await packState(d, t)) }
  }
  // A season pack: which of its watched episodes can go now, which cannot and why, and which already went (packtrim.ts).
  const packState = async (d: any, t: any) => {
    if (!d.is_pack) return { packWatched: [] }
    const p = await trimPlan(d.torrent_id, t).catch((e: any) => ({ ok: false, why: e?.message ?? String(e), files: [], skipped: [], trimmed: [], episodes: 0, watched: 0, list: [], anyway: [] }))
    return { packWatched: p.files, pack: { episodes: p.episodes, watched: p.watched, trimmed: p.trimmed, skipped: p.skipped, why: p.ok ? '' : p.why, list: p.list } }
  }
  const out: any[] = new Array(rows.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(8, rows.length) }, async () => {
    for (let i = next++; i < rows.length; i = next++) out[i] = await one(rows[i])
  }))
  // The finished-seeding view itself: only torrents that hold the whole thing and have met BTN's seeding goal are in it.
  return { requirements: config.seed, downloads: out, finished: groupFinished(out), disk: diskInfo(), minFreeGb: config.minFreeGb, minFreePct: config.minFreePct, warnFreePct: config.warnFreePct, autoPausePct: config.auto.pausePct, folder: config.downloadDir, hidden: hiddenList() }
})
/** A viewer tapped "Something's wrong", or playback failed on its own. Quiet duplicates are dropped. */
app.post('/api/report', auth, async (req) => {
  const b = (req.body ?? {}) as any
  const torrentId = Number.isInteger(Number(b.torrentId)) && Number(b.torrentId) > 0 ? Number(b.torrentId) : null
  const seriesId = Number.isInteger(Number(b.seriesId)) && Number(b.seriesId) > 0 ? Number(b.seriesId) : null
  const kind = b.kind === 'auto' ? 'auto' : 'manual'
  const label = String(b.label ?? '').slice(0, 40), message = String(b.message ?? '').slice(0, 300)
  const dup = db.prepare('SELECT 1 FROM reports WHERE user_id = ? AND torrent_id IS ? AND label = ? AND kind = ? AND created_at > ? AND resolved_at IS NULL').get(req.user!.id, torrentId, label, kind, now() - 600)
  if (!dup) db.prepare('INSERT INTO reports (user_id, torrent_id, series_id, label, kind, message, created_at) VALUES (?,?,?,?,?,?,?)').run(req.user!.id, torrentId, seriesId, label, kind, message, now())
  return { ok: true }
})
/**
 * What Flix itself saw: the hits the player took, the streams it dropped, the pieces that were late.
 * Kept in memory and on disk, and only ever shown to an admin.
 */
app.get('/api/admin/diag', admin, async (req) => {
  const q = (req.query ?? {}) as any
  const n = Math.max(1, Math.min(3000, Number(q.n) || 200))
  const areas = String(q.area ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const tail = diagTail(3000).filter((e) => (!areas.length || areas.includes(e.area)) && (!q.level || e.lvl === q.level)).slice(-n)
  return {
    counts: diagCounts(),
    files: diagFiles(),
    // The box as it is now: a hitch during a transcode on a loaded CPU has a different cause from one on an idle one.
    host: { cpus: cpus().length, model: cpus()[0]?.model ?? '', load: loadavg().map((x) => Math.round(x * 100) / 100), uptimeH: Math.round(uptime() / 360) / 10, memMb: Math.round(freemem() / 1048576), totalMb: Math.round(totalmem() / 1048576), node: process.version },
    hls: hlsSummary(),
    events: tail,
  }
})
const CLIENT_ERRORS = new Set(['error', 'fail', 'jserror', 'mediaerror'])
const CLIENT_WARNS = new Set(['stall', 'stalled', 'recover', 'drift', 'resync', 'stuck', 'apierror', 'slowapi', 'decode', 'cold', 'stepdown'])
/** The whole log on disk, every rotated file oldest first, as one download an admin can send on. */
app.get('/api/admin/diag/download', admin, async (_req, reply) => {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')
  return reply.type('application/x-ndjson').header('content-disposition', `attachment; filename="flix-log-${stamp}.ndjson"`).header('cache-control', 'no-store').send(diagAll())
})
/** A viewer's player saying what it felt: a stall, a seek, a picture that fell back. Kept with the server's own stream events. */
app.post('/api/diag/client', auth, async (req) => {
  const b = (req.body ?? {}) as any
  const kind = String(b.kind ?? '').slice(0, 24)
  if (!kind) return { ok: false }
  // The rest of what the player knew at that moment, as it chose to send it: kept as plain values only, a bounded number of
  // them, strings cut short and scrubbed (see redact), so a player can describe itself fully without filling the log.
  const ctx: Record<string, unknown> = {}
  if (b.ctx && typeof b.ctx === 'object') {
    for (const [k, v] of Object.entries(b.ctx).slice(0, 48)) {
      if (!/^[a-zA-Z][\w.]{0,30}$/.test(k)) continue
      if (typeof v === 'number' || typeof v === 'boolean' || v === null) ctx[k] = v
      else if (typeof v === 'string') ctx[k] = redact(v).slice(0, 400)
      else if (Array.isArray(v)) ctx[k] = v.slice(0, 12).map((x) => (typeof x === 'number' || typeof x === 'boolean' ? x : redact(x).slice(0, 80)))
    }
  }
  // The picture on screen ran dry: whatever is being cut ahead for the next episode gives the disk back at once.
  if (kind === 'stall' || kind === 'stalled') noteStall()
  const at = Number(b.at) || null
  diag(b.area === 'trailer' ? 'trailer' : 'client', kind, {
    // File 0 is the first file of a torrent, not a missing one; and what a client sends is cut short before it is kept.
    torrent: Number(b.torrentId) || null, file: Number.isInteger(b.fileIndex) ? b.fileIndex : null, at, bufferedAhead: Number(b.bufferedAhead) || 0,
    height: Number(b.height) || null, readyState: Number(b.readyState) || null, paused: !!b.paused,
    stalledForMs: Number(b.stalledForMs) || null, from: Number(b.from) || null, attempts: Number(b.attempts) || null, why: b.why == null ? null : String(b.why).slice(0, 20), code: b.code == null ? null : String(b.code).slice(0, 40), message: b.message == null ? null : String(b.message).slice(0, 300), user: req.user!.id,
    // Which kind of source the player attached (copy, encode, file), what sound it carries, whether a pipeline had to be
    // torn down first, and -- for 'drift' -- how far the picture is behind the sound. Without these, "the sound does not
    // match the video" cannot be told from a plain stall in the log.
    family: b.family == null ? null : String(b.family).slice(0, 12), audio: b.audio == null ? null : String(b.audio).slice(0, 24),
    destroyed: b.destroyed == null ? null : !!b.destroyed, driftMs: Number.isFinite(Number(b.driftMs)) ? Number(b.driftMs) : null,
    // Which page load (sid) and which opening of the player (pid) this came from, so one viewing reads as one story.
    sid: b.sid == null ? null : String(b.sid).slice(0, 16), pid: b.pid == null ? null : String(b.pid).slice(0, 16), ...ctx,
  }, CLIENT_ERRORS.has(kind) ? 'error' : CLIENT_WARNS.has(kind) ? 'warn' : 'info')
  return { ok: true }
})
app.get('/api/admin/reports', admin, async () => ({
  reports: db.prepare(`SELECT p.id, p.kind, p.label, p.message, p.created_at, u.name AS user, r.series, r.group_name, r.resolution, r.seeders
    FROM reports p LEFT JOIN users u ON u.id = p.user_id LEFT JOIN releases r ON r.torrent_id = p.torrent_id
    WHERE p.resolved_at IS NULL ORDER BY p.created_at DESC LIMIT 100`).all(),
}))
app.post('/api/admin/reports/resolve', admin, async (req) => {
  const id = (req.body as any)?.id
  if (id === 'all') db.prepare('UPDATE reports SET resolved_at = ? WHERE resolved_at IS NULL').run(now())
  else db.prepare('UPDATE reports SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL').run(now(), Number(id))
  return { ok: true }
})
app.get('/api/admin/ratings', admin, async () => ratingsStatus())
app.get('/api/admin/health', admin, async () => ({ issues: await health(), backup: lastBackup() }))
app.get('/api/admin/storage', admin, async () => {
  const h = storageHistory(), disk = diskInfo()
  return { ...h, disk, fullInDays: disk ? fullInDays(h.points, disk.free - freeFloor(disk)) : null }
})
/** Let a download go as soon as BTN's seeding rule is met, without waiting for people who have not started it (anyone partway through still keeps it). */
app.post('/api/admin/downloads/:id/when-seeded', admin, async (req) => {
  const id = Number((req.params as any).id), on = !!(req.body as any)?.on
  const r = db.prepare(`UPDATE downloads SET remove_when_seeded = ? WHERE torrent_id = ? AND state = 'active'`).run(on ? 1 : 0, id)
  if (!r.changes) throw Object.assign(new Error('Not an active download'), { statusCode: 404 })
  return { on }
})
/**
 * Remove only the watched episodes of a season pack (the ones trimPlan allows), which also stops the pack seeding. The page asks
 * for a confirmation that says so first; the rules are checked again here, so a request made by hand cannot go further.
 */
app.post('/api/admin/downloads/:id/trim', admin, async (req) => {
  const id = Number((req.params as any).id)
  const files = ((req.body as any)?.files ?? []) as unknown[]
  if (!Array.isArray(files) || !files.length || !files.every((n) => Number.isInteger(n))) throw Object.assign(new Error('Which episodes? None were given'), { statusCode: 400 })
  try {
    const anyway = (req.body as any)?.anyway === true
    const r = await trimPack(id, files as number[], anyway ? 'removed by admin: watched episodes of a season pack, not by everyone' : 'removed by admin: watched episodes of a season pack', { anyway })
    return { ok: true, removed: r.trimmed.length, freed: r.freed, labels: r.trimmed.map((f) => f.label) }
  } catch (e: any) { throw Object.assign(new Error(e?.message ?? String(e)), { statusCode: 409 }) }
})
app.delete('/api/admin/downloads/:id', admin, async (req) => {
  const id = Number((req.params as any).id)
  const d = db.prepare(`SELECT info_hash FROM downloads WHERE torrent_id=? AND state='active'`).get(id) as any
  if (!d) throw Object.assign(new Error('Not an active download'), { statusCode: 404 })
  // The seeding requirement cannot be overridden: only allow removal once it is met (or nothing was ever downloaded).
  // If the engine cannot be read, the seeding requirement cannot be checked either: fail closed, never open.
  const t = await engine.info(d.info_hash).catch((e: any) => {
    console.warn(`[admin] could not read engine state for ${d.info_hash} (${e?.message ?? e}); refusing removal`)
    return null
  })
  if (!t)
    throw Object.assign(new Error('Could not read the torrent from the engine, so the BTN seeding requirement cannot be confirmed; refusing to remove'), { statusCode: 409 })
  const blocked = removalBlocked(t, id)
  if (blocked) throw Object.assign(new Error(blocked), { statusCode: 409 })
  // Nor while somebody is still partway through it: that would take the file out from under them.
  const watching = pendingViewers(id)
  if (watching.length)
    throw Object.assign(new Error(`Still being watched by ${watching.join(', ')}; refusing to remove until they finish or release it`), { statusCode: 409 })
  await removeDownload(id, d.info_hash, 'removed by admin')
  return { ok: true }
})
/**
 * Remove a whole show, or one season of one, in a single action -- the point of grouping the finished-seeding view.
 *
 * mode 'watched' (the default, the Remove beside a show or season) takes only the episodes everybody has finished, that
 * have met BTN's seeding goal and that nobody is partway through, and leaves the rest. mode 'all' (Delete show, behind a
 * confirmation dialog) takes every episode, watched or not; any still short of the seeding goal is marked to go the moment
 * it reaches it, because that goal is never broken. The engine must be readable for every member before anything is
 * touched (fail closed), and the removal itself is removeDownload(), the same call the single delete makes.
 */
async function groupDelete(seriesId: number, season: number | null, mode: 'all' | 'watched', why: string, userId?: number, listed?: Map<string, any>) {
  if (!Number.isInteger(seriesId)) throw Object.assign(new Error('Which show? No show was given'), { statusCode: 400 })
  if (season !== null && !Number.isInteger(season)) throw Object.assign(new Error('Which season? That season is not a number'), { statusCode: 400 })
  const rows = db.prepare(`SELECT d.torrent_id, d.info_hash, r.series, r.series_id, r.season, r.episode, r.episode_end, r.label, r.is_pack
    FROM downloads d JOIN releases r ON r.torrent_id = d.torrent_id
    WHERE d.state = 'active' AND r.series_id = ?${season == null ? '' : ' AND r.season = ?'}`).all(seriesId, ...(season == null ? [] : [season])) as any[]
  if (!rows.length) throw Object.assign(new Error('Flix is not holding anything for this show any more'), { statusCode: 404 })
  // Read every member from the engine first. Fail closed: a member Flix cannot see cannot be proved to have met the goal.
  // The engine's list is read once for all of them (or handed in, for a pass over every show), not one round trip each;
  // only a member missing from it is asked about on its own.
  const live: GroupRow[] = []
  const engineOf = new Map<number, any>()
  const all = listed ?? await engineByHash()
  for (const r of rows) {
    const t = all.get(String(r.info_hash).toLowerCase()) ?? await engine.info(r.info_hash).catch((e: any) => {
      console.warn(`[admin] could not read engine state for ${r.info_hash} (${e?.message ?? e}); refusing group removal`)
      return null
    })
    if (!t) throw Object.assign(new Error(`Could not read ${episodeLabel(r)} from the download engine, so its BTN seeding requirement cannot be confirmed; nothing was removed`), { statusCode: 409 })
    engineOf.set(r.torrent_id, t)
    const k = whyKept(t, r.torrent_id)
    live.push({ torrent_id: r.torrent_id, series_id: r.series_id, series: r.series, season: r.season, episode: r.episode, episode_end: r.episode_end, is_pack: r.is_pack,
      label: r.label, state: 'active', left: trimmedPackWhole(r.torrent_id) ? 0 : t.amount_left, size: t.size, seedMet: seedingDone(t, r.torrent_id), ratio: k.seed.ratio, seedHours: k.seed.hours,
      notWatched: k.notWatched, watching: pendingViewers(r.torrent_id) })
  }
  const plan = groupDeletePlan(live, { seriesId, season }, mode)
  // Remove watched also takes the watched episodes out of season packs that stay (packtrim.ts), which stops those packs
  // seeding; the page asks first and says so. A pack that goes whole is not trimmed as well.
  const trims: { torrentId: number; files: number[] }[] = []
  if (mode === 'watched') for (const r of rows.filter((x) => x.is_pack && !plan.torrentIds.includes(x.torrent_id))) {
    const p = await trimPlan(r.torrent_id, engineOf.get(r.torrent_id)).catch(() => null)
    if (p?.ok) trims.push({ torrentId: r.torrent_id, files: p.files.map((f) => f.index) })
  }
  if (!plan.ok && !trims.length) throw Object.assign(new Error(plan.why), { statusCode: 409 })
  let removed = 0, freed = 0
  const failed: string[] = []
  const hash = new Map(rows.map((r) => [r.torrent_id, r.info_hash]))
  for (const r of live.filter((x) => plan.torrentIds.includes(x.torrent_id))) {
    try {
      await removeDownload(r.torrent_id, hash.get(r.torrent_id)!, why)
      removed++
      freed += r.size ?? 0
    } catch (e: any) { failed.push(`${episodeLabel(r)}: ${e?.message ?? e}`) }
  }
  let trimmed = 0
  for (const x of trims) {
    try {
      const r = await trimPack(x.torrentId, x.files, 'removed by admin: watched episodes of a season pack')
      removed += r.trimmed.length; trimmed += r.trimmed.length; freed += r.freed
    } catch (e: any) { failed.push(`a season pack: ${e?.message ?? e}`) }
  }
  // Still short of the seeding goal: goes the moment it reaches it, without waiting for anyone to watch it.
  const queue = db.prepare(`UPDATE downloads SET remove_when_seeded = 1 WHERE torrent_id = ? AND state = 'active'`)
  for (const id of plan.queued) queue.run(id)
  if (!removed && !plan.queued.length) throw Object.assign(new Error(`Nothing was removed: ${failed.join('; ')}`), { statusCode: 409 })
  // Delete show means the person wants the show gone, not just its files. The release rows stay -- they are the catalog,
  // and a purge would be undone by the next BTN sync -- so without a hidden row the cards came straight back, which is
  // exactly what happened on the box at 0.3.116. Only mode 'all' over the whole show: removing the watched episodes of a
  // season is a cleanup, not "I am done with this". See hidden.ts for when it comes back.
  const hide = mode === 'all' && season === null
  if (hide && userId != null) hideSeries(seriesId, userId)
  return { removed, trimmed, freed, failed, queued: plan.queued.length, kept: mode === 'all' ? [] : plan.kept.filter((k) => !trims.some((x) => x.torrentId === k.torrentId)), hidden: hide }
}

app.post('/api/admin/downloads/group-delete', admin, async (req) => {
  const b = (req.body ?? {}) as any
  const seriesId = Number(b.seriesId)
  const season = b.season == null || b.season === '' ? null : Number(b.season)
  const mode = b.mode === 'all' ? 'all' : 'watched'
  const why = mode === 'all' ? 'removed by admin, whole show' : season == null ? 'removed by admin, watched episodes of the show' : `removed by admin, watched episodes of season ${season}`
  return groupDelete(seriesId, season, mode, why, req.user!.id)
})
/** Bring a hidden show back before it has anything new in it: the Restore beside it in Settings. */
app.post('/api/admin/hidden/restore', admin, async (req) => {
  const b = (req.body ?? {}) as any
  const ids: number[] = (Array.isArray(b.seriesIds) ? b.seriesIds : [b.seriesId]).map(Number)
  if (!ids.length || !ids.every(Number.isInteger)) throw Object.assign(new Error('Which show? No show was given'), { statusCode: 400 })
  // One show can be hidden under several series ids (see hiddenList): they all come back together.
  if (!ids.map((id) => unhideSeries(id)).some(Boolean)) throw Object.assign(new Error('That show is not hidden any more'), { statusCode: 404 })
  catalogChanged(ids) // the listings cached the hidden set against the catalog version
  return { hidden: false }
})
/**
 * "Remove all Watched+Seeded", the button on the low-space strip: every episode everybody has finished, across every show,
 * that has met BTN's seeding goal -- and nothing else.
 *
 * It is the same rule as the Remove beside a show, run over the whole library rather than one show, so the seeding gate
 * still holds per episode: a pack that has not met its goal is left alone, and an episode nobody watched is kept. A pack
 * that IS trimmed stops seeding, which is allowed once the goal is met. Each show is done on its own, so one pack Flix
 * cannot read does not stop the rest.
 */
app.post('/api/admin/downloads/remove-watched-seeded', admin, async () => {
  const ids = (db.prepare("SELECT DISTINCT r.series_id FROM downloads d JOIN releases r ON r.torrent_id = d.torrent_id WHERE d.state = 'active' AND r.series_id IS NOT NULL").all() as { series_id: number }[]).map((r) => r.series_id)
  if (!ids.length) throw Object.assign(new Error('Flix is not holding anything any more'), { statusCode: 404 })
  let removed = 0, trimmed = 0, freed = 0
  const failed: string[] = []
  const listed = await engineByHash() // one read of the engine for every show, not one request per torrent
  for (const seriesId of ids) {
    const r = await groupDelete(seriesId, null, 'watched', 'removed by admin from the low-space strip', undefined, listed).catch((e: any) => {
      const m = String(e?.message ?? e)
      // "Nothing was removed" for one show is normal: it just has nothing finished yet. Anything else is worth saying.
      if (!/^Nothing was removed/.test(m)) failed.push(m)
      return null
    })
    if (!r) continue
    removed += r.removed; trimmed += r.trimmed; freed += r.freed
    failed.push(...r.failed)
  }
  if (!removed) throw Object.assign(new Error(`Nothing was removed: ${failed[0] ?? 'no episode is both watched and done seeding yet'}`), { statusCode: 409 })
  return { removed, trimmed, freed, failed }
})
const userRow = (u: any) => ({ id: u.id, name: u.name, is_admin: !!u.is_admin, created_at: u.created_at, allowed: parseAllowed(u.allowed_ratings), hasPin: !!u.pin_hash, hasPassword: !!u.pass_hash, avatar: u.avatar ?? null })
const adminCount = () => (db.prepare('SELECT COUNT(*) c FROM users WHERE is_admin = 1').get() as any).c as number

app.get('/api/admin/users', admin, async () => ({
  users: (db.prepare('SELECT id, name, is_admin, created_at, allowed_ratings, pin_hash, pass_hash, avatar FROM users ORDER BY id').all() as any[]).map(userRow),
  ratings: RATINGS, ratingLookup: !!(config.omdb.apiKey || config.tmdb.apiKey),
}))
app.post('/api/admin/users', admin, async (req) => {
  const { name, password, isAdmin, allowedRatings } = req.body as any
  return createUser(String(name ?? ''), String(password ?? ''), !!isAdmin, cleanAllowed(allowedRatings))
})
app.patch('/api/admin/users/:id', admin, async (req) => {
  const id = Number((req.params as any).id)
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as any
  if (!u) throw notFound('No such user')
  const b = req.body as any
  // An account that can no longer be called a child (made admin, or allowed TV-MA) needs a password from now on.
  const nextAllowed = 'allowedRatings' in b ? cleanAllowed(b.allowedRatings) : parseAllowed(u.allowed_ratings)
  const nextAdmin = 'isAdmin' in b ? !!b.isAdmin : !!u.is_admin
  if (b.password !== undefined && String(b.password).length < 8) throw Object.assign(new Error('Password must be at least 8 characters'), { statusCode: 400 })
  if (!u.pass_hash && b.password === undefined && !isChild(nextAdmin, nextAllowed))
    throw Object.assign(new Error(`Set a password for ${u.name} first: admins and anyone allowed TV-MA need one`), { statusCode: 400 })
  // Every refusal comes before the first write: a change that is turned down must not have half happened (the ratings
  // used to be saved before "there must always be one admin" or a bad PIN refused the rest of the same request).
  if ('isAdmin' in b && !b.isAdmin && u.is_admin && adminCount() <= 1) throw Object.assign(new Error('There must always be at least one admin'), { statusCode: 400 })
  const pin = 'pin' in b ? (b.pin === null || b.pin === '' ? null : String(b.pin)) : undefined
  if (typeof pin === 'string' && !/^\d{4,8}$/.test(pin)) throw Object.assign(new Error('A PIN is 4 to 8 digits'), { statusCode: 400 })
  if ('allowedRatings' in b) db.prepare('UPDATE users SET allowed_ratings = ? WHERE id = ?').run(nextAllowed ? JSON.stringify(nextAllowed) : null, id)
  if ('isAdmin' in b) db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(b.isAdmin ? 1 : 0, id)
  if (pin !== undefined) setPin(id, pin)
  if (b.password !== undefined) {
    db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(String(b.password)), id)
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id) // sign them out everywhere
  }
  return userRow(db.prepare('SELECT * FROM users WHERE id = ?').get(id))
})
app.post('/api/admin/users/:id/invite', admin, async (req) => {
  const id = Number((req.params as any).id)
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) throw notFound('No such user')
  return { token: createInvite(id), days: 7 }
})
app.delete('/api/admin/users/:id', admin, async (req) => {
  const id = Number((req.params as any).id)
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as any
  if (!u) throw notFound('No such user')
  if (id === req.user!.id) throw Object.assign(new Error("You can't remove your own account"), { statusCode: 400 })
  if (u.is_admin && adminCount() <= 1) throw Object.assign(new Error('There must always be at least one admin'), { statusCode: 400 })
  db.prepare('DELETE FROM users WHERE id = ?').run(id) // sessions and watch holds cascade, so their unwatched shows stop being kept
  return { ok: true }
})

// ---- settings ----------------------------------------------------------------
// The BTN key is write-only: the API reports whether it is set and its last 4 characters, never the key.
app.get('/api/admin/settings', admin, async () => ({ btn: btnKeyStatus(), qb: qbStatus(), tmdb: tmdbKeyStatus(), omdb: omdbKeyStatus(), opensubtitles: openSubtitlesKeyStatus(), tvmaze: tvmazeStatus(), pace: paceStatus(), transcode: { ...transcodeStatus(), ...(await encoderStatus()) } }))
app.put('/api/admin/settings/pace', admin, async (req) => {
  const b = (req.body as any) ?? {}
  setPace({ enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined, capKbps: b.capKbps === undefined ? undefined : Number(b.capKbps) })
  return { pace: paceStatus() }
})
app.put('/api/admin/settings/transcode', admin, async (req) => {
  const b = (req.body as any) ?? {}
  if (typeof b.profile === 'string') setTranscodeProfile(b.profile)
  if (typeof b.hardware === 'boolean') setTranscodeHardware(b.hardware)
  if (typeof b.mode === 'string') setTranscodeMode(b.mode)
  return { transcode: { ...transcodeStatus(), ...(await encoderStatus()) } }
})
// Measure the encoder again: the answer changes when compose gains /dev/dri, or when the driver underneath is replaced.
app.post('/api/admin/settings/transcode/test', admin, async () => {
  const e = await encoderInfo()
  const r = await e.retest()
  // The whole picture, so the page can show the mode it settled on and not only the name of the encoder.
  return { encoder: r.encoder, hardware: r.encoder !== 'libx264', gpuDevice: e.gpuDevice, transcode: { ...transcodeStatus(), ...(await encoderStatus()) } }
})
app.put('/api/admin/settings/btn', admin, async (req) => {
  const key = String((req.body as any)?.apiKey ?? '').trim()
  if (key.length > 200 || /\s/.test(key)) throw Object.assign(new Error('That does not look like an API key'), { statusCode: 400 })
  setBtnApiKey(key)
  startBtnSync()
  return { btn: btnKeyStatus() }
})
/** Make one authenticated call so the admin can see whether the key (and this server's IP) is accepted. */
app.post('/api/admin/settings/btn/test', admin, async () => {
  const info = await btnCall<any>('userInfo')
  return { ok: true, username: typeof info?.Username === 'string' ? info.Username : null }
})

app.put('/api/admin/settings/tmdb', admin, async (req) => {
  const key = String((req.body as any)?.apiKey ?? '').trim()
  if (key.length > 200 || /\s/.test(key)) throw Object.assign(new Error('That does not look like an API key'), { statusCode: 400 })
  setTmdbApiKey(key)
  return { tmdb: tmdbKeyStatus() }
})
/** One cheap authenticated TMDB call, so the admin sees whether the key is accepted. */
app.post('/api/admin/settings/tmdb/test', admin, async () => {
  const { apiKey, apiUrl } = config.tmdb
  if (!apiKey) throw Object.assign(new Error('No TMDB key set'), { statusCode: 400 })
  const res = await fetch(`${apiUrl}/configuration?api_key=${encodeURIComponent(apiKey)}`, { signal: AbortSignal.timeout(15_000) }).catch((e) => {
    throw Object.assign(new Error(`Could not reach TMDB: ${e.message}`), { statusCode: 502 })
  })
  if (res.status === 401) throw Object.assign(new Error('TMDB rejected this key'), { statusCode: 400 })
  if (!res.ok) throw Object.assign(new Error(`TMDB returned HTTP ${res.status}`), { statusCode: 502 })
  return { ok: true }
})
/**
 * TVmaze needs no key (it is a free public API; a key exists only for their paid Premium user API, which Flix does not
 * use), so there is no key field here: just the address it is asked at, and whether it is answering.
 */
app.put('/api/admin/settings/tvmaze', admin, async (req) => {
  setTvmazeUrl(String((req.body as any)?.url ?? ''))
  return { tvmaze: tvmazeStatus() }
})
/** Ask for one well-known show, so the admin sees the name come back rather than a bare "ok". */
app.post('/api/admin/settings/tvmaze/test', admin, async () => {
  const base = config.art.tvmazeUrl
  if (!base) throw Object.assign(new Error('TVmaze is switched off: the base URL is empty'), { statusCode: 400 })
  const show = await tvmazeGet('/shows/82').catch((e: any) => {
    throw Object.assign(new Error(e?.message === `HTTP 404` ? `${base}/shows/82 answered not found` : `TVmaze: ${e?.message ?? e}`), { statusCode: 502 })
  })
  return { ok: true, name: typeof show?.name === 'string' ? show.name : null, url: base, tvmaze: tvmazeStatus() }
})
app.put('/api/admin/settings/omdb', admin, async (req) => {  const key = String((req.body as any)?.apiKey ?? '').trim()
  if (key.length > 200 || /\s/.test(key)) throw Object.assign(new Error('That does not look like an API key'), { statusCode: 400 })
  setOmdbApiKey(key)
  if (key) refreshRatings() // fetch every missing IMDb score now, not when each show's old answer expires
  return { omdb: omdbKeyStatus() }
})
/** Ask OMDb about a well-known title, so the admin sees whether the key is accepted. */
app.post('/api/admin/settings/omdb/test', admin, async () => {
  const { apiKey, apiUrl } = config.omdb
  if (!apiKey) throw Object.assign(new Error('No OMDb key set'), { statusCode: 400 })
  const res = await fetch(`${apiUrl}/?i=tt0903747&apikey=${encodeURIComponent(apiKey)}`, { signal: AbortSignal.timeout(15_000) }).catch((e) => {
    throw Object.assign(new Error(`Could not reach OMDb: ${e.message}`), { statusCode: 502 })
  })
  if (res.status === 401) throw Object.assign(new Error('OMDb rejected this key (a new key must be activated from the email OMDb sends)'), { statusCode: 400 })
  if (!res.ok) throw Object.assign(new Error(`OMDb returned HTTP ${res.status}`), { statusCode: 502 })
  const j = await res.json() as any
  if (j.Response === 'False') throw Object.assign(new Error(`OMDb: ${j.Error}`), { statusCode: 400 })
  return { ok: true }
})
app.put('/api/admin/settings/opensubtitles', admin, async (req) => {
  const key = String((req.body as any)?.apiKey ?? '').trim()
  if (key.length > 200 || /\s/.test(key)) throw Object.assign(new Error('That does not look like an API key'), { statusCode: 400 })
  setOpenSubtitlesApiKey(key)
  forgetOnlineSubs()
  return { opensubtitles: openSubtitlesKeyStatus() }
})
/** One authenticated OpenSubtitles call (the key's own download allowance), so the admin sees whether the key is accepted. */
app.post('/api/admin/settings/opensubtitles/test', admin, async () => {
  const { openSubtitlesKey: apiKey, openSubtitlesUrl: apiUrl } = config.subs
  if (!apiKey) throw Object.assign(new Error('No OpenSubtitles key set'), { statusCode: 400 })
  const res = await fetch(`${apiUrl}/infos/formats`, { headers: { 'api-key': apiKey, 'user-agent': 'Flix v0.3', accept: 'application/json' }, signal: AbortSignal.timeout(15_000) }).catch((e) => {
    throw Object.assign(new Error(`Could not reach OpenSubtitles: ${e.message}`), { statusCode: 502 })
  })
  if (res.status === 401 || res.status === 403) throw Object.assign(new Error('OpenSubtitles rejected this key'), { statusCode: 400 })
  if (!res.ok) throw Object.assign(new Error(`OpenSubtitles returned HTTP ${res.status}`), { statusCode: 502 })
  return { ok: true }
})
app.put('/api/admin/settings/qb', admin, async (req) => {
  const b = (req.body ?? {}) as any
  if (b.reset) clearQb()
  else {
    const url = String(b.url ?? '').trim(), user = String(b.user ?? '').trim(), password = String(b.password ?? '')
    if (!/^https?:\/\/[^\s/]+/i.test(url) || url.length > 300) throw Object.assign(new Error('Enter the qBittorrent address, like http://127.0.0.1:8080'), { statusCode: 400 })
    if (!user || user.length > 100 || password.length > 200) throw Object.assign(new Error('Enter the qBittorrent username'), { statusCode: 400 })
    setQb({ url, user, password })
  }
  return { qb: qbStatus() }
})
/** Log in to qBittorrent with the saved settings so the admin sees whether they work. */
app.post('/api/admin/settings/qb/test', admin, async () => {
  try { return { ok: true, version: await qb.reconnect() } }
  catch (e: any) { throw Object.assign(new Error(`Could not connect to qBittorrent: ${e.message}`), { statusCode: 502 }) }
})

// ---- boot -------------------------------------------------------------------
// Not wiped on boot any more: a copy made ahead of time is worth keeping across a restart. It is trimmed to the cache cap
// instead, oldest first, which is the same guard that runs while the app is up.
evictHls(Math.round(config.hls.cacheMaxGb * GIB))
startPrebuild()
startOfflineSweeper()
startSpriteSweeper()
startExtrasPlanner()
const runSweep = startSweeper()
setInterval(() => void paceTick().catch(() => {}), 15_000).unref() // lets the downloads speed back up once nobody has played for a minute

let btnSyncStarted = false
/** Start the periodic catalog sync once a key exists; safe to call again (e.g. after the key is saved). */
function startBtnSync() {
  if (!config.btn.apiKey) return false
  if (btnSyncStarted) return true
  btnSyncStarted = true
  syncLatest().catch((e) => app.log.warn(`initial BTN sync failed: ${e.message}`))
  setInterval(() => syncLatest().catch((e) => app.log.warn(`BTN sync failed: ${e.message}`)), 30 * 60_000).unref()
  return true
}

export async function start() {
  try {
    await qb.setup()
    await recoverPace() // before anything else: a box that rebooted mid-episode must not stay throttled
    app.log.info(`qBittorrent ${await qb.version()} connected`)
  } catch (e: any) {
    app.log.error(`Cannot reach qBittorrent at ${config.qb.url}: ${e.message}. Playback will fail until it is available.`)
  }
  try {
    await app.listen({ port: config.port, host: process.env.HOST ?? '0.0.0.0' })
    diag('server', 'started', { version: APP_VERSION, node: process.version, pid: process.pid, cpus: cpus().length, memMb: Math.round(totalmem() / 1048576), freeMb: Math.round(freemem() / 1048576), gpuDevice: gpuPresent(), hardware: config.transcode.hardware, dataDir: config.dataDir, downloadDir: config.downloadDir })
  } catch (e: any) {
    if (e.code === 'EADDRINUSE') app.log.fatal(`Port ${config.port} is already in use: another Flix (or other app) is still running. Stop it, or set PORT in .env.`)
    else app.log.fatal(`Could not start the web server: ${e.message}`)
    process.exit(1)
  }
  // Work out the cached listings now rather than on the first person's Home: building them reads every release row.
  try { listable(); unavailableSeries(); hiddenShows(); allShows(); peersByShow() } catch (e: any) { app.log.warn(`could not warm the listings: ${e.message}`) }
  startCrawler()
  startNetworkCrawler()
  // yt-dlp for the TV's trailers is fetched a couple of minutes after start, so the first trailer held does not wait for it.
  setTimeout(() => { void ytDlp().catch(() => null) }, 120_000).unref()
  startRatingSweeper() // the shows nobody has opened a page for get their score in the background, inside OMDb's daily cap
  await relocateDownloads() // point every torrent at the Downloads folder Flix is set to use now, without taking any out of the engine
  await recheckMissingFiles() // then let qBittorrent re-verify the ones whose files it cannot find there (a moved folder), nothing re-added or deleted
  startAutoDownloads()
  startBackups()
  if (!startBtnSync()) app.log.warn('No BTN API key set (BTN_API_KEY or Settings): the catalog will stay empty')
  void runSweep
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.ts')) await start()
