import * as dl from '/downloads.js'
import { playView } from '/player.js'
const $ = (s, el = document) => el.querySelector(s)
const app = $('#app'), top = $('#top')
const rmq = matchMedia('(prefers-reduced-motion: reduce)')
const smooth = () => (rmq.matches ? 'auto' : 'smooth')
let me = null, cleanup = null, navToken = 0, retryT = null
/** The page before this one in this visit, or null when the app opened straight onto it (a show page's Back reads it). */
let cameFrom = null
// The last /api/me answer, kept for views that render outside the router: addressHint reads its addresses, and a
// variable local to route() left Settings throwing "st is not defined" before the page could draw.
let myState = null
window.__flixBooted = true

/**
 * Did this request end up at Umbrel's sign-in instead of at Flix?
 * Umbrel puts every installed app behind its own login on another port, so when that
 * session has lapsed the fetch is redirected to a different origin -- which the browser
 * refuses, and all the app sees is a failed request. A second look with redirect:'manual'
 * turns that refusal into something readable: an opaqueredirect.
 */
// One look answers every failure for a few seconds: while the server is down every call fails, and each used to send a probe
// of its own (a page's worth of failing calls was twice as many failing requests). A device that knows it is offline has
// no gate to find, so it sends none.
let gateLook = null
function wentThroughGate() {
  if (!navigator.onLine) return Promise.resolve(false)
  if (gateLook && Date.now() - gateLook.at < 5000) return gateLook.p
  const p = (async () => {
    try {
      const r = await fetch('/api/me', { redirect: 'manual', cache: 'no-store' })
      return r.type === 'opaqueredirect' || (r.redirected && !String(r.url).endsWith('/api/me'))
    } catch { return false }
  })()
  gateLook = { at: Date.now(), p }
  return p
}

const gated = (msg) => Object.assign(new Error(msg), { gate: true })
const GATE_MSG = 'Umbrel signed you out. This app sits behind Umbrel’s own login; sign in to Umbrel, then open Flix again.'

/* ---------- the player's side of the log ----------
 * Everything the box's log needs to tell one viewing from another and to say what the device was doing: a page-load id
 * (sid) and a player id (pid) on every line, the device once per page load, and the player's state at the moment of each
 * event. Sent with fetch keepalive, never through api() (whose own failures are logged here), throttled per kind so a burst
 * cannot flood the box, and never allowed to throw.
 */
const LOG_SID = Math.random().toString(36).slice(2, 10)
let logHelloSent = false
let logPlayer = null // set by playView: { pid, state() } -- the open player's own answer to "where are you?"
const logSeen = new Map()
function clog(kind, data = {}, ctx = {}) {
  try {
    // A device that knows it is offline cannot reach the box, so the line would only be one more failing request.
    if (!navigator.onLine) return
    const now = Date.now(), seen = logSeen.get(kind) ?? { n: 0, at: now }
    // 30 a minute of one kind is the story, errors included: an error thrown from a timer used to send several lines a
    // second for as long as the page stayed open. How many were held back goes with the first line of the next minute.
    let dropped = 0
    if (now - seen.at > 60_000) { dropped = Math.max(0, seen.n - 30); seen.n = 0; seen.at = now }
    logSeen.set(kind, seen)
    if (++seen.n > 30) return
    if (dropped) data = { ...data, dropped }
    let st = {}
    try { st = logPlayer?.state?.() ?? {} } catch { /* the player is half torn down */ }
    const body = { kind, sid: LOG_SID, pid: logPlayer?.pid ?? null, ...data, ctx: { route: location.hash.slice(0, 80), ...st, ...ctx } }
    fetch('/api/diag/client', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), keepalive: true, cache: 'no-store' }).catch(() => {})
  } catch { /* logging must never break the page */ }
}
/** What this device is, once per page load: the line every other line of this sid is read against. */
function logHello() {
  const c = navigator.connection
  clog('hello', {}, {
    ua: navigator.userAgent, tv: isTv, car: isCar, touch: matchMedia('(pointer: coarse)').matches, screen: `${screen.width}x${screen.height}`,
    viewport: `${innerWidth}x${innerHeight}`, dpr: devicePixelRatio, lang: navigator.language, canPlay: CAN_PLAY, hls: !!(window.MediaSource || window.ManagedMediaSource), // what hls.js needs; it is only loaded with the player now
    standalone: matchMedia('(display-mode: standalone)').matches, shell: typeof shell !== 'undefined' ? !!shell : null, online: navigator.onLine,
    net: c?.effectiveType ?? null, downMbps: c?.downlink ?? null, mem: navigator.deviceMemory ?? null, cores: navigator.hardwareConcurrency ?? null,
  })
}
// A script error or a promise nobody caught, with where it came from: these left no trace before.
addEventListener('error', (e) => { if (e.error || e.message) clog('jserror', {}, { message: String(e.message || e.error?.message).slice(0, 300), source: String(e.filename || '').split('/').pop(), line: e.lineno, col: e.colno, stack: String(e.error?.stack || '').split('\n').slice(0, 5).join(' | ').slice(0, 600) }) })
addEventListener('unhandledrejection', (e) => { const r = e.reason; clog('jserror', {}, { message: String(r?.message ?? r).slice(0, 300), unhandled: true, stack: String(r?.stack || '').split('\n').slice(0, 5).join(' | ').slice(0, 600) }) })
// The page going behind something and coming back: a phone locking mid-episode explains a stall that follows.
document.addEventListener('visibilitychange', () => { if (logPlayer) clog('visibility', {}, { hidden: document.hidden }) })
// The page being too busy to answer (the "controls stuck" reports): any task over a second while an episode is open.
try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (logPlayer && e.duration > 1000) clog('longtask', {}, { ms: Math.round(e.duration) }) }).observe({ type: 'longtask', buffered: false }) } catch { /* not this browser */ }

/*
 * Pages drawn at once from their last visit. Home and a show's page keep the answers they were last drawn from (per
 * profile), so coming back to one draws it straight away from those, and the fresh answers -- asked for at the same time --
 * redraw it quietly only if anything changed (see route). `pageCache` holds them as text, so nothing a page does to the
 * objects it was handed can change what is kept. And a page's own requests start together with the sign-in check rather
 * than after it (`ahead`): asked for once, the answer is handed to whichever call asks for that path next.
 */
const pageCache = new Map()
// Home, Leaving soon and the last ten or so shows: each is a whole answer kept as text, and a television has little memory to spare.
const PAGE_CACHE_MAX = 12
const cacheable = (p) => p === '/api/home' || p === '/api/leaving' || /^\/api\/series\/\d+$/.test(p)
const cacheKey = (p) => (me?.id ?? '-') + ' ' + p
/** Set only while a page's builder runs up to its first wait (keptView): its requests are answered from pageCache, or fail.
    Never held across a wait, or a request from anywhere else that happened to go out meanwhile was answered from the
    cache too (or failed with "not kept"). */
let fromCache = false
/** Starts a page's builder with its requests answered from pageCache. An async builder runs synchronously up to its first
    await, which is where it asks for its answers, so the flag is set for exactly that and no longer. */
function keptView(build) {
  fromCache = true
  try { return build() } finally { fromCache = false }
}
/** The paths whose answers came back different from the ones kept for them. */
const pageChanged = new Set()
const ahead = new Map()
const askAhead = (path) => { if (ahead.has(path)) return; const p = apiFetch(path); p.catch(() => {}); ahead.set(path, p) }
/** `signal` lets a caller drop a request it no longer wants (a search overtaken by more typing). */
async function api(path, body, method, timeoutMs, signal) {
  const get = !body && (!method || method === 'GET')
  if (get && fromCache && cacheable(path)) {
    const kept = pageCache.get(cacheKey(path))
    if (kept == null) throw new Error('not kept')
    return JSON.parse(kept)
  }
  let p
  if (get && ahead.has(path)) { p = ahead.get(path); ahead.delete(path) } else p = apiFetch(path, body, method, timeoutMs, signal)
  const data = await p
  if (get && cacheable(path)) keepPage(path, data)
  return data
}
/** Keep an answer as the one a page is next drawn from; true when it differs from the one kept before. */
function keepPage(path, data) {
  // The answer's own text when there is one (rawText): the same as stringifying it again, without doing it on every fetch.
  const k = cacheKey(path), text = rawText.get(data) ?? JSON.stringify(data)
  if (pageCache.get(k) === text) return false
  pageChanged.add(path)
  pageCache.delete(k); pageCache.set(k, text)
  if (pageCache.size > PAGE_CACHE_MAX) pageCache.delete(pageCache.keys().next().value)
  return true
}
/** The text each JSON answer arrived as, for keepPage to compare and keep. */
const rawText = new WeakMap()
async function apiFetch(path, body, method, timeoutMs, signal) {
  const apiT0 = Date.now()
  let res
  if (path === '/api/diag/client' && body && !body.sid) {
    let st = {}
    try { st = logPlayer?.state?.() ?? {} } catch { /* torn down */ }
    body = { ...body, sid: LOG_SID, pid: logPlayer?.pid ?? null, ctx: { ...st, ...(body.ctx ?? {}) } }
  }
  try {
    res = await fetch(path, { method: method ?? (body ? 'POST' : 'GET'), headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, cache: 'no-store',
      signal: timeoutMs && signal && AbortSignal.any ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : timeoutMs ? AbortSignal.timeout(timeoutMs) : signal })
  } catch (e) {
    // Dropped by the caller: nothing went wrong, so nothing is logged or probed.
    if (e.name === 'AbortError' || signal?.aborted) throw Object.assign(new Error('Stopped.'), { aborted: true })
    if (path !== '/api/diag/client') clog('apierror', {}, { path: path.split('?')[0].slice(0, 120), ms: Date.now() - apiT0, network: e.name || 'error', online: navigator.onLine })
    if (e.name === 'TimeoutError') throw new Error('The Flix server took too long to answer.')
    if (await wentThroughGate()) throw gated(GATE_MSG)
    if (!navigator.onLine) throw new Error('This device looks offline.')
    throw new Error('The Flix server did not answer.')
  }
  // A page came back where JSON was expected. If the answer was a success (or a redirect we
  // followed), it is Umbrel's sign-in page rather than Flix; a plain error stays an error.
  const ctype = res.headers.get('content-type') || ''
  if (!ctype.includes('json')) {
    if (res.ok || res.redirected) throw gated(GATE_MSG)
    // A proxy in front of Flix (Cloudflare's 524 when an answer takes over 100 s) answers with a page of its own: the status
    // is kept, so a caller can tell "the server is slow" from "the server said no".
    throw Object.assign(new Error(`Flix answered ${res.status}${res.statusText ? ' ' + res.statusText : ''}.`), { status: res.status, gateway: res.status >= 502 })
  }
  const raw = await res.text().catch(() => '')
  if (signal?.aborted) throw Object.assign(new Error('Stopped.'), { aborted: true })
  let data
  try { data = JSON.parse(raw) } catch { data = {} }
  if (data && typeof data === 'object') rawText.set(data, raw)
  const took = Date.now() - apiT0
  if (res.status >= 500) clog('apierror', {}, { path: path.split('?')[0].slice(0, 120), status: res.status, ms: took, said: String(data.error ?? '').slice(0, 200) })
  else if (took > 5000 && !path.startsWith('/api/diag')) clog('slowapi', {}, { path: path.split('?')[0].slice(0, 120), status: res.status, ms: took })
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, pin: !!data.pin, gated: !!data.gated, after: data.after ?? null, space: !!data.space, need: Number(data.need) || 0, arriving: !!data.arriving })
  return data
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const GIB = 1073741824, TIB = GIB * 1024 // every size is binary, the server's messages included
const gb = (n) => (n / GIB).toFixed(2) + ' GB'
const mbps = (n) => (n / 1048576).toFixed(1) + ' MB/s'
const go = (h) => { location.hash = h }
const hue = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7)
const pct = (p, d) => Math.min(100, Math.round((p / (d || 1)) * 100))

/* ---------- profile marks ---------- */
// What a person chooses for their profile is a colour: their initial, set in the app's own type, on a deep two-tone
// gradient with the same glass edge as the logo -- quiet enough to sit in the top bar, distinct enough to tell people apart
// on "Who's watching?". The ids are the ones the server has always stored (src/auth.ts AVATAR_IDS: they were little
// creatures once), so everyone's saved choice simply becomes its colour. Someone who never chose gets one from their name.
const AVATARS = ['fox', 'owl', 'cat', 'bunny', 'frog', 'whale', 'octopus', 'bee', 'panda', 'axolotl', 'raccoon', 'hedgehog']
/** [name, light corner, deep corner] for each id. */
const AV_TONES = {
  fox: ['Ember', '#ff9a6b', '#8f2a1c'], owl: ['Dusk', '#b4a2ff', '#3b2178'], cat: ['Slate', '#a9b8cc', '#2c3a4e'],
  bunny: ['Blush', '#ffb0cf', '#86234f'], frog: ['Moss', '#9be2a6', '#1d5a38'], whale: ['Tide', '#8fd6ff', '#0e4a73'],
  octopus: ['Orchid', '#efa0ff', '#5e1d70'], bee: ['Amber', '#ffd77a', '#8a5310'], panda: ['Pearl', '#eef0f4', '#545b69'],
  axolotl: ['Coral', '#ffab9c', '#9c2f3c'], raccoon: ['Graphite', '#8c93a1', '#16191f'], hedgehog: ['Sand', '#ecd2a8', '#6e4f2f'],
}
/** A profile's mark: its chosen colour (or one from its name) with its initial on it. It fills whatever holds it. */
/** The colour a profile is shown in: the one it chose, else the one its name gives it. */
const avKey = (id, name) => (AV_TONES[id] ? id : AVATARS[hue(name || '?') % AVATARS.length])
function avMark(id, name) {
  const key = avKey(id, name)
  const [, a, b] = AV_TONES[key]
  const ch = [...String(name || '?').trim()][0]?.toUpperCase() || '?'
  return `<span class="avm" style="--a:${a};--b:${b}" aria-hidden="true"><span>${esc(ch)}</span></span>`
}

/** Counts the logo's copies, for their gradient ids (I.logo). */
let logoN = 0
const I = {
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z"/></svg>',
  plus: '<svg class="pl" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5-7 7 7 7"/></svg>',
  next: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 5 7 7-7 7"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 11v9H4v-9zM7 11l4-8a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.8 20H7"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="transform:rotate(180deg)"><path d="M7 11v9H4v-9zM7 11l4-8a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.8 20H7"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
  dl: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/></svg>',
  // Save to this phone for offline viewing: a phone with an arrow going into it. Not the plain arrow, which is Flix fetching a show.
  phoneDl: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M12 7.5v6"/><path d="m9.4 11.2 2.6 2.6 2.6-2.6"/><path d="M10 17.5h4"/></svg>',
  // Saved on this device: a phone with a tick on it, the way Netflix marks a downloaded episode.
  saved: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="m9.2 12.2 2 2 3.8-4.2"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="8.5" y="8.5" width="7" height="7" rx="1.2"/></svg>',
  check: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>',
  // The F's middle arm is a play button. Same artwork as /icon.svg. A fresh set of gradient ids for every copy: they all
  // shared one set before, which the page resolves to its first copy (the header's), and while the header is hidden the
  // browser does not paint that copy's gradients, so every other logo on screen lost its glass tile.
  get logo() { const n = ++logoN; return `<svg viewBox="0 0 512 512" aria-hidden="true"><defs><linearGradient id="fxl-${n}-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#232838" stop-opacity=".5"/><stop offset="1" stop-color="#06070b" stop-opacity=".66"/></linearGradient><radialGradient id="fxl-${n}-hl" cx=".2" cy="0" r="1"><stop offset="0" stop-color="#fff" stop-opacity=".3"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></radialGradient><radialGradient id="fxl-${n}-gl" cx=".88" cy="1" r=".95"><stop offset="0" stop-color="#ff3d6e" stop-opacity=".4"/><stop offset=".65" stop-color="#ff3d6e" stop-opacity="0"/></radialGradient><linearGradient id="fxl-${n}-ed" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".6"/><stop offset=".45" stop-color="#fff" stop-opacity=".08"/><stop offset="1" stop-color="#ff8a4c" stop-opacity=".5"/></linearGradient></defs><rect width="512" height="512" rx="118" fill="url(#fxl-${n}-bg)"/><rect width="512" height="512" rx="118" fill="url(#fxl-${n}-gl)"/><rect width="512" height="512" rx="118" fill="url(#fxl-${n}-hl)"/><rect x="2" y="2" width="508" height="508" rx="116" fill="none" stroke="url(#fxl-${n}-ed)" stroke-width="4"/><g fill="#fff"><rect x="140" y="116" width="76" height="280" rx="38"/><rect x="140" y="116" width="232" height="76" rx="38"/><path transform="translate(242 287) scale(.906) translate(-242 -287)" d="M242 228c0-16 17-26 31-18l102 59c14 8 14 28 0 36l-102 59c-14 8-31-2-31-18z"/></g></svg>` },
}

/** On a television a poster tile is asked for at 342px (src/art.ts getPosterThumb): a hundred full-size posters were
    hundreds of megabytes of decoded pictures on a set with little memory to spare, and that is what made its menus drag. */
/**
 * A tile's poster. The originals are 780px (TMDB's w780, or a larger TVmaze one) for tiles 134-200px wide, so a page of
 * sixty tiles downloaded several times the picture it showed. Off the television the browser chooses from the cut-down
 * copies the server keeps (POSTER_WIDTHS in art.ts) by the screen's pixel density, the original only when nothing smaller
 * is sharp enough; the television, short on picture memory, always takes the 342px one, as before.
 */
const posterImg = (url) => {
  if (!/^\/api\/art\/\d+\/poster$/.test(url)) return `src="${esc(url)}"`
  if (isTv) return `src="${esc(url)}?w=342"`
  return `src="${esc(url)}?w=342" srcset="${esc(url)}?w=342 342w, ${esc(url)}?w=500 500w, ${esc(url)} 780w" sizes="(max-width: 640px) 134px, 168px"`
}
/** A poster-shaped block: generated colour + title underneath, real artwork fades in over it once loaded. */
const art = (url, name) => `<div class="poster ph" style="--h:${hue(name)}"><span class="ph-t">${esc(name)}</span>${url ? `<img class="fade" loading="lazy" decoding="async" ${posterImg(url)} alt="" onload="this.classList.add('in')" onerror="this.remove()">` : ''}</div>`

/** Set a hero backdrop: banner if it exists, then the trailer's still frame, otherwise a blurred poster. */
function backdrop(el, banner, poster, still, name) {
  const load = (u, cls) => new Promise((ok, no) => { if (!u) return no(); const i = new Image(); i.onload = () => ok(u); i.onerror = no; i.src = u }).then((u) => { el.style.backgroundImage = `url("${u}")`; el.className = 'bd ' + cls; requestAnimationFrame(() => el.classList.add('in')) })
  // No picture at all: a soft wash in the show's own colour (the one its stand-in poster has), so the space reads as meant
  // rather than as something that failed to load. Same size as a picture would have been, so nothing below it moves.
  const bare = () => { if (!name) return; el.style.setProperty('--h', hue(name)); el.className = 'bd bare'; requestAnimationFrame(() => el.classList.add('in')) }
  load(banner, '').catch(() => load(still, '')).catch(() => load(poster, 'blur')).catch(bare)
}

/** Swap the page with a cross-fade when the browser supports View Transitions. */
/**
 * A page that is nothing but a message (an empty library, no search results) shows it in the middle of what is on screen
 * under the header, not hanging just below whatever came above it. Measured, because what sits above it varies.
 */
function centerFills() {
  for (const el of app.querySelectorAll('.empty.fill')) {
    el.style.minHeight = ''
    const top = el.getBoundingClientRect().top + scrollY, head = document.getElementById('top')?.offsetHeight ?? 0
    el.style.minHeight = Math.max(200, Math.round(innerHeight + head - 2 * top)) + 'px'
  }
}
addEventListener('resize', () => centerFills())

async function swap(fn) {
  window.scrollTo({ top: 0, behavior: 'instant' }) // html has smooth scrolling; a jump here must not animate
  let ran = false
  const mine = navToken // a view transition paints on the next frame: a page asked for since must not be painted over by this one
  const once = () => { if (!ran) { ran = true; if (mine === navToken) fn() } }
  // Not on a television: the cross-fade snapshots the whole screen twice, and on a TV's chip that is a stutter on every page.
  // Never into, out of or between episodes either: while a view transition runs the screen is a frozen snapshot of the old
  // page, and one that stalls (see the guard below) left the controls of a starting episode -- or of the one Up next had
  // just left -- stuck on screen while a <video> was being torn down and another opened underneath. The player has its own
  // entrance (the logo), so the cross-fade bought nothing there.
  const player = location.hash.startsWith('#/play/') || location.hash.startsWith('#/offplay/') || !!document.querySelector('.player')
  if (!rmq.matches && !isTv && !player && document.startViewTransition) {
    // A view transition can stall (the new page is built but never painted until something else happens), so never wait on one for long.
    const guard = setTimeout(once, 400)
    try { await document.startViewTransition(once).updateCallbackDone } catch { /* fall through */ }
    clearTimeout(guard)
  }
  once()
  centerFills()
  // A television gets no cross-fade (two snapshots of the whole screen), but a page that simply appears reads as a jolt:
  // the new one eases in on opacity alone, which the compositor does without repainting anything.
  if (isTv && !rmq.matches && app.animate) app.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' })
}

/** What a page looks like before it has arrived: the same shapes in the same places, so nothing jumps when the real one lands.
    The pieces shimmer one after another (--k) rather than all at once, and the whole thing fades in so a quick load never flashes it. */
function skeleton(kind) {
  const bar = (w, h = 14, k = 0, extra = '') => `<div class="skel" style="width:${w};height:${h}px;--k:${k};${extra}"></div>`
  if (kind === 'series') {
    return `<div class="skeleton"><section class="s-hero${isTv || isCar ? '' : ' has-back'}"><div class="s-in pad"><div class="skel sk-poster"></div>
      <div class="s-meta" style="flex:1;display:grid;gap:14px;align-content:end">${bar('55%', 44)}${bar('38%', 16, 1)}${bar('260px', 46, 2, 'border-radius:999px')}</div></div></section>
      <div class="pad">${bar('70ch', 14, 1, 'max-width:100%;margin-top:26px')}${bar('60ch', 14, 2, 'max-width:100%;margin-top:10px')}
      <div style="margin-top:34px;display:grid;gap:12px">${[0, 1, 2, 3, 4].map((i) => `<div class="skel" style="height:92px;--k:${i}"></div>`).join('')}</div></div></div>`
  }
  const row = (n) => `<div class="skel" style="width:180px;height:20px;margin:39px 0 27px;--k:${n}"></div><div style="display:flex;gap:18px;overflow:hidden">${[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => `<div class="sk-tile"><div class="skel" style="aspect-ratio:2/3;--k:${i + n}"></div>${bar('70%', 12, i + n, 'margin-top:10px')}</div>`).join('')}</div>`
  return `<div class="skeleton"><div class="skel sk-hero"><div class="pad" style="position:absolute;left:0;right:0;bottom:40px;display:grid;gap:14px">${bar('34%', 46, 1, 'background:rgba(255,255,255,.07)')}${bar('18%', 16, 2, 'background:rgba(255,255,255,.07)')}<div style="display:flex;gap:12px">${bar('150px', 46, 3, 'border-radius:999px;background:rgba(255,255,255,.1)')}${bar('130px', 46, 4, 'border-radius:999px;background:rgba(255,255,255,.07)')}</div></div></div><div class="pad">${row(0)}${row(2)}</div></div>`
}

/* ---------- top bar ---------- */
/** Set when typing in the search field opened the results page: the new header picks up the field where the old one left off. */
let keepSearch = false
function renderTop() {
  // Signed out: drop the header's markup too, so its search form can never be mistaken for the sign-in form.
  if (!me) { top.hidden = true; top.innerHTML = ''; return }
  top.hidden = false
  const typed = keepSearch ? $('#q') : null, typedAt = typed ? [typed.value, typed.selectionStart, typed.selectionEnd] : null
  keepSearch = false
  top.innerHTML = `<a class="brand" href="#/" aria-label="Flix home" tabindex="-1">${I.logo}<span>Flix</span></a>
    ${isTv ? `<a class="search tvsearch" id="tvs" href="#/search" aria-label="Search shows">${I.search}<span>Search shows</span></a>` : ''}
    <form class="search" id="sf" role="search"${isTv ? ' hidden' : ''}>${I.search}<input id="q" type="search" placeholder="Search shows" aria-label="Search shows" autocomplete="off" enterkeyhint="search"></form>
    <div class="hact"><button class="avatar has-art" id="av" aria-label="Account menu" aria-haspopup="true">${avMark(me.avatar, me.name)}</button></div>`
  // The logo always means home. When the address is already `#/` (or a live search has rewritten it), a plain link would not
  // fire hashchange, so the tap did nothing: go there explicitly, clear the search and return to the top.
  $('.brand').onclick = (e) => {
    e.preventDefault()
    $('#q').value = ''
    const open = $('.menu'); if (open) closeMenu(open)
    if (location.hash === '#/') { window.scrollTo({ top: 0, behavior: 'instant' }); route() } else go('#/')
  }
  const q = $('#q'), sf = $('#sf')
  const cur = new URLSearchParams((location.hash.split('?')[1]) || '').get('q')
  if (typedAt) { q.value = typedAt[0]; q.focus({ preventScroll: true }); try { q.setSelectionRange(typedAt[1], typedAt[2]) } catch { /* not a text field */ } }
  // Letters typed while this page was on its way: search for all of them, not just the first.
  if (typedAt && typedAt[0].trim() !== (cur ?? '')) queueMicrotask(() => q.oninput?.())
  else if (cur) q.value = cur
  // In the car the header's logo, search and avatar are the car's own buttons (see window.__flixCar), so the search bar is
  // only on screen from the search button until it is left empty.
  if (isCar) { top.classList.toggle('car-find', !!cur); q.onblur = () => { if (!q.value.trim()) top.classList.remove('car-find') } }
  // Live search: what Flix already knows lands almost at once, then BTN's results fill in. Neither navigates or swaps the
  // page, so the field keeps focus and the caret, and a slow answer never overwrites a newer one.
  // Asking BTN is slow and spends its API budget, so that waits until typing pauses rather than going out for every letter,
  // and an answer that would draw the same tiles again is left alone, so the grid does not flash while it settles.
  // BTN is asked only from the third letter (two letters match half the catalogue and cost a search each), and a request
  // overtaken by more typing is dropped rather than left to finish (liveStop).
  let liveT = 0, fullT = 0, liveN = 0, liveStop = null
  const show = (view, v) => {
    if (!/^#?\/?(\?|$)/.test(location.hash)) return
    history.replaceState(null, '', v ? '#/?q=' + encodeURIComponent(v) : '#/')
    if (v && $('#app [data-live]')?.dataset.live === view.key) return
    // The page drawn before this one is put away first, as route() does: Home's billboard trailer and slideshow otherwise
    // lived on behind a detached billboard, one more with every letter typed and cleared.
    cleanup?.(); cleanup = null
    view(); centerFills()
  }
  q.oninput = () => {
    clearTimeout(liveT); clearTimeout(fullT)
    liveStop?.abort(); const stop = (liveStop = new AbortController()).signal
    const v = q.value.trim(), mine = ++liveN
    // Typing on any other page (a show, Settings) goes straight to the results, the way it does from Home: before this the
    // field took the letters and nothing happened until Enter. It is a page of its own, so Back returns to where it started,
    // and the field keeps focus, the caret and anything typed while the results page is being built (see renderTop).
    if (v && !/^#?\/?(\?|$)/.test(location.hash)) { keepSearch = true; go('#/?q=' + encodeURIComponent(v)); return }
    liveT = setTimeout(async () => {
      if (!v) { const r = await homeView('').catch(() => null); if (r && mine === liveN) { show(r, v); window.scrollTo({ top: 0, behavior: 'instant' }) } return }
      const quick = await homeView(v, true, stop).catch(() => null)
      if (quick && mine === liveN) show(quick, v)
    }, 120)
    if (v.length >= 3) fullT = setTimeout(async () => {
      let full = await homeView(v, false, stop).catch(() => null)
      if (full && mine === liveN) show(full, v)
      // The server answers from what it has and reads the shows it has not seen yet in the background (`checking`): ask what
      // it has again every few seconds until those are in, as long as nobody has typed since.
      for (let i = 0; full?.checking > 0 && i < SEARCH_RECHECKS && mine === liveN; i++) {
        await new Promise((r) => { fullT = setTimeout(r, SEARCH_RECHECK_MS) })
        if (mine !== liveN) return
        full = await homeView(v, true, stop).catch(() => null)
        if (full && mine === liveN) show(full, v)
      }
    }, 650)
  }
  sf.onsubmit = (e) => { e.preventDefault(); const t = q.value.trim(); go(t ? '#/?q=' + encodeURIComponent(t) : '#/'); q.blur(); if (isTv) setTimeout(() => $('#app .tile')?.focus({ preventScroll: true }), 500) }
  $('#av').onclick = (e) => {
    e.stopPropagation()
    const old = $('.menu'); if (old) return closeMenu(old)
    const m = document.createElement('div'); m.className = 'menu'
    const many = profiles().length > 1 || (profiles().length === 1 && profiles()[0].name !== me.name)
    m.innerHTML = `<div class="who">Signed in as <b>${esc(me.name)}</b></div><a href="#/profile">Profile</a>${many ? '<button id="sw">Switch profile</button>' : ''}${canDownload ? '<a href="#/downloads">Saved on this device</a>' : ''}${me.is_admin ? '<a href="#/settings">Settings</a>' : ''}${!isTv && !isCar && matchMedia('(hover: hover) and (pointer: fine)').matches ? '<button id="keys">Keyboard shortcuts</button>' : ''}<button id="lo">Sign out</button>`
    top.appendChild(m)
    $('#lo').onclick = async () => {
      await api('/api/logout', {}).catch(() => {})
      store.set('profiles', profiles().filter((p) => p.name !== me.name)); me = null
      if (profiles().length) go('#/profiles'); else route()
    }
    const ks = $('#keys'); if (ks) ks.onclick = () => showShortcuts()
    const sw = $('#sw'); if (sw) sw.onclick = () => { try { sessionStorage.removeItem('flix.picked') } catch { /* ignore */ } go('#/profiles') }
    m.querySelectorAll('a').forEach((a) => a.onclick = () => closeMenu(m))
    // A remote lands on the first entry; Up and Down walk the list (see focusStops); Back closes it.
    if (isTv) m.querySelector('a, button')?.focus({ preventScroll: true })
  }
}
/* ---------- platform ---------- */
// Declared before anything can render, because the header and the account menu both ask "is this a television?"
// (a TV is the one place with no install button).
const isTv = /SMART-?TV|Tizen|Web0S|WebOS|AFT[A-Z]|Android TV|Google ?TV|BRAVIA|CrKey|TV FlixApp/i.test(navigator.userAgent)
if (isTv) document.documentElement.classList.add('tv')
// The car screen of the Android app (Android Auto, android/.../car/FlixScreen.java): the same pages on a wide, short screen
// the car shares with its own buttons, and sound that reaches the car's speakers later than the picture reaches its screen.
const isCar = /FlixCar/.test(navigator.userAgent)
if (isCar) document.documentElement.classList.add('car')
/**
 * Android Auto draws a strip of its own buttons over the top of the car screen and will not leave it off, so on every page
 * but the player it is Flix's header: the logo, search and the avatar; in the player, the logo alone, as Back (FlixScreen.onGetTemplate).
 * A tap there arrives here,
 * and does what the page's own would; false tells FlixScreen the page could not (it then loads Flix afresh for the logo).
 */
if (isCar) window.__flixCar = (what) => {
  // In the player the strip's Flix mark is Back, and leaves the episode for Flix's home.
  if (what === 'back') { if (!me) return false; go('#/'); return true }
  if (!me || top.hidden) return false
  if (what === 'home') { $('.brand')?.click(); return true }
  if (what === 'menu') { $('#av')?.click(); return true }
  if (what === 'search') {
    const q = $('#q')
    if (top.classList.contains('car-find') && !q.value.trim()) { top.classList.remove('car-find'); q.blur(); return true }
    top.classList.add('car-find'); q.focus({ preventScroll: true }); return true
  }
  return false
}
// Downloads are for taking an episode away from the internet, and a television never leaves the house: a TV has no
// Downloads page, no download buttons, and keeps no episodes in its own storage (anything an older version saved is
// cleared, since a TV's storage is small and the episode streams from the server anyway).
const canDownload = !isTv && dl.supported()
if (isTv) dl.clear().catch(() => {})
// What this player can decode, asked once of the player itself. Only the device knows whether the screen behind it has an
// HEVC or AV1 decoder, and the box used to assume nobody did above 1080p -- which refused 4K files that play perfectly as
// they are and told the viewer they would need converting.
const CAN_PLAY = (() => {
  const el = document.createElement('video')
  const t = { h264: 'video/mp4; codecs="avc1.640028"', hevc: 'video/mp4; codecs="hvc1.1.6.L153.B0"', av1: 'video/mp4; codecs="av01.0.08M.08"', vp9: 'video/mp4; codecs="vp09.00.10.08"', vp8: 'video/webm; codecs="vp8"' }
  try { return Object.keys(t).filter((c) => !!el.canPlayType(t[c])) } catch { return [] }
})()

function closeMenu(m) { if (!m || m.classList.contains('out')) return; m.classList.add('out'); setTimeout(() => m.remove(), 150) }
addEventListener('click', () => { for (const m of document.querySelectorAll('.menu:not(.out)')) closeMenu(m) })
// The bar turns solid once the page has scrolled past its first 30px. Asked of an IntersectionObserver watching a 30px mark at
// the top of the document, not by reading scrollY on every scroll event: that read has the browser bring the page's layout up
// to date there and then, mid-scroll, which is the work the frame was about to do anyway, done twice.
;(() => {
  if (!('IntersectionObserver' in window)) { addEventListener('scroll', () => top.classList.toggle('solid', scrollY > 30), { passive: true }); return }
  const mark = document.createElement('div')
  mark.setAttribute('aria-hidden', 'true')
  mark.style.cssText = 'position:absolute;top:0;left:0;width:1px;height:31px;pointer-events:none;visibility:hidden'
  document.body.prepend(mark)
  new IntersectionObserver(([e]) => top.classList.toggle('solid', !e.isIntersecting)).observe(mark)
})()
// The light behind the glass (#ambient, style.css) holds still once nothing has been touched or scrolled for 20 seconds, and
// while the page is hidden: a phone left on Home, a computer's tab left open, kept the graphics chip moving two or three
// screen-sized layers (and re-blurring every frosted surface over them) for a drift nobody was looking at. It is paused where
// it is (animation-play-state), so it stops and later drifts on from the same place, with nothing to see jump. Any input
// wakes it. A television's light never moves at all (style.css), so nothing is watched there.
;(() => {
  if (isTv) return
  const IDLE_MS = 20_000, root = document.documentElement
  let last = Date.now(), timer = 0
  const check = () => {
    timer = 0
    const left = IDLE_MS - (Date.now() - last)
    if (left > 50) timer = setTimeout(check, left) // input came meanwhile: one timer, moved on, not one per event
    else root.classList.add('amb-still')
  }
  const wake = () => {
    last = Date.now()
    if (document.hidden) return
    if (root.classList.contains('amb-still')) root.classList.remove('amb-still')
    if (!timer) timer = setTimeout(check, IDLE_MS)
  }
  // Capture, so a rail or a sheet scrolling on its own (scroll does not bubble) counts as well as the page.
  for (const t of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll']) addEventListener(t, wake, { passive: true, capture: true })
  document.addEventListener('visibilitychange', () => { if (document.hidden) root.classList.add('amb-still'); else wake() })
  timer = setTimeout(check, IDLE_MS)
})()
// "/" goes to the search field from anywhere outside the player, the way most sites do.
addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) || e.target.isContentEditable) return
  const q = $('#q'); if (!q || top.hidden || $('.player') || $('.pin-modal')) return
  e.preventDefault(); q.focus(); q.select()
})

/* ---------- profiles ("Who's watching?") ---------- */
// Each profile used on this device keeps its own long-lived sign-in in local storage, so switching never asks for a password.
const profiles = () => store.get('profiles', [])
/** The colour chosen in Profile, kept on this device's saved profile so "Who's watching?" shows it too. */
function syncProfileAvatar() {
  const ps = profiles(), i = ps.findIndex((p) => p.name === me?.name)
  if (i >= 0 && (ps[i].avatar || null) !== (me.avatar || null)) { ps[i] = { ...ps[i], avatar: me.avatar || null }; store.set('profiles', ps) }
}
async function rememberProfile(drop) {
  if (!me) return
  try {
    const { token } = await api('/api/device-token', {})
    store.set('profiles', [...profiles().filter((p) => p.name !== me.name && p.name !== drop), { name: me.name, token, avatar: me.avatar || null }])
  } catch { /* the picker just won't list them */ }
}
const picked = () => { try { return sessionStorage.getItem('flix.picked') === '1' } catch { return true } }
const markPicked = () => { try { sessionStorage.setItem('flix.picked', '1') } catch { /* ignore */ } }
const goHome = () => {
  // Already at the root: draw it again, but leave the entry alone -- replacing it throws away the guard that stops Back
  // from closing the app at the home screen (see armRoot).
  if (location.hash === '#/' || !location.hash) { route(); return }
  history.replaceState(null, '', '#/'); route()
}
let signinHint = ''

function profilesView() {
  return () => {
    top.hidden = true
    const ps = profiles()
    app.innerHTML = `<div class="who-wrap"><h1>Who’s watching?</h1><div class="who-grid">${ps.map((p, i) => `<button class="who-tile rise" style="--i:${i}" data-n="${esc(p.name)}"><span class="who-av has-art">${avMark(p.avatar, p.name)}</span><span>${esc(p.name)}</span></button>`).join('')}
      <a class="who-tile rise" style="--i:${ps.length}" href="#/signin"><span class="who-av add">+</span><span>Add profile</span></a></div>
      <button class="btn who-manage" id="wm" aria-pressed="false">Manage profiles</button><p class="dim who-hint" id="wh" hidden>Tap a profile to take it off this device. It stays on Flix, and can be added back with its password or a sign-in link.</p></div>`
    // Manage: tapping a profile takes it off this device's list instead of opening it. Nothing on the server changes.
    const wrap = $('.who-wrap'), wm = $('#wm')
    wm.onclick = () => { const on = !wrap.classList.contains('managing'); wrap.classList.toggle('managing', on); wm.setAttribute('aria-pressed', String(on)); wm.textContent = on ? 'Done' : 'Manage profiles'; $('#wh').hidden = !on }
    app.querySelectorAll('.who-tile[data-n]').forEach((b) => b.onclick = async () => {
      if (wrap.classList.contains('managing')) {
        const ok = await askConfirm({ title: `Remove ${b.dataset.n} from this device?`, body: `<p>${esc(b.dataset.n)} stays on Flix. To use this profile here again, sign in with its password or a sign-in link.</p>`, confirm: 'Remove from device' })
        if (!ok) return
        store.set('profiles', profiles().filter((x) => x.name !== b.dataset.n))
        if (me?.name === b.dataset.n) { await api('/api/logout', {}).catch(() => {}); me = null }
        if (!profiles().length) return go('#/signin')
        return swap(profilesView()).then(() => $('#wm')?.click())
      }
      const p = ps.find((x) => x.name === b.dataset.n)
      let pin, msg = ''
      for (;;) {
        try { const r = await api('/api/switch', { token: p.token, pin }); me = r.user; markPicked(); return goHome() }
        catch (e) {
          // Only the server saying this sign-in is no longer good forgets it. A server that did not answer, a restart or
          // Umbrel's own login in the way used to wipe the profile off the device too, and with it the way back in.
          if (!e.pin && e.status !== 401) return flashNote(e.message)
          if (!e.pin) { store.set('profiles', profiles().filter((x) => x.name !== p.name)); signinHint = p.name; return go('#/signin') }
          if (e.status === 429) { msg = e.message; pin = await askPin(p.name, msg, true); if (pin === null) return; continue }
          pin = await askPin(p.name, pin ? e.message : ''); if (pin === null) return
        }
      }
    })
    const f = $('.who-tile'); if (f) f.focus()
  }
}

/** Android's Back button outside the player (see MainActivity, which never hands Back to the page as a key press): what is
    open on top of the page closes first -- the PIN box, the account menu -- instead of the page going back underneath it
    and leaving the box floating over the page before. False lets the WebView go back as usual. */
function pageBack() {
  if (previewBack()) return true
  const pin = document.querySelector('.pin-modal')
  if (pin) { pin.querySelector('#pc')?.click(); return true }
  const menu = document.querySelector('#top > .menu:not(.out)')
  if (menu) { closeMenu(menu); $('#av')?.focus({ preventScroll: true }); return true }
  // On the home screen, scrolled down a few rows: Back brings the page to the top, with the first thing highlighted, as every
  // TV app does, before it is ever counted toward leaving. A remote has no other way back up a long page.
  if (backToTop()) return true
  return false
}
function backToTop() {
  if ($('.player') || (location.hash !== '#/' && location.hash !== '') || scrollY < 120) return false
  window.scrollTo({ top: 0, behavior: 'instant' })
  if (isTv) ($('#app .hero .btn.primary') || $('#app .tile'))?.focus({ preventScroll: true })
  return true
}
window.__flixBack = pageBack

/** A small "enter your PIN" box. Resolves with the digits, or null when cancelled. */
function askPin(name, error = '', locked = false) {
  return new Promise((done) => {
    const m = document.createElement('div'); m.className = 'pin-modal'
    m.innerHTML = `<form class="pin-box" role="dialog" aria-label="PIN for ${esc(name)}"><b>${esc(name)}’s PIN</b><input class="field" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="off" aria-label="PIN" ${locked ? 'disabled' : ''}>
      <div class="err" role="alert">${esc(error)}</div><div class="row-form"><button type="button" class="btn" id="pc">Cancel</button><button class="btn primary" ${locked ? 'disabled' : ''}>OK</button></div></form>`
    document.body.appendChild(m)
    const f = $('input', m); f.focus()
    const end = (v) => { m.remove(); done(v) }
    m.querySelector('form').onsubmit = (e) => { e.preventDefault(); if (f.value.length >= 4) end(f.value) }
    $('#pc', m).onclick = () => end(null)
    m.addEventListener('keydown', (e) => { if (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') { e.preventDefault(); end(null) } })
  })
}

/**
 * Download: the one place a show is fetched. A glass sheet that says what Flix will get -- the whole show, or the seasons chosen --
 * and how much of it is already here, then asks the server to start. Resolves with the number of episodes started, or 0 when
 * cancelled. This fetches onto the Flix server so every episode starts at once; it never puts anything on this device (that is the
 * phone icon beside an episode on the show page).
 */
function downloadSheet({ seriesId, name, season }) {
  return new Promise((done) => {
    const m = document.createElement('div'); m.className = 'pin-modal'
    m.innerHTML = `<div class="pin-box dl-sheet" role="dialog" aria-modal="true" aria-labelledby="dst">
      <div class="dl-head"><span class="dl-poster"><img src="/api/art/${seriesId}/poster?w=342" alt="" onerror="this.remove()"></span><div class="dl-ht"><b id="dst">Download ${esc(name)}</b><span>Flix gets it ready, so episodes start instantly.</span></div></div>
      <div class="dl-opts" id="dopts" role="group" aria-label="What to download"><div class="dl-load">Checking what is available…</div></div>
      <div class="dl-warn" id="dwarn" role="status" hidden></div>
      <div class="row-form"><button type="button" class="btn" id="pc">Cancel</button><button type="button" class="btn primary" id="pok" disabled>Download</button></div></div>`
    document.body.appendChild(m)
    const end = (v) => { m.remove(); done(v) }
    m.addEventListener('keydown', (e) => { if (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') { e.preventDefault(); end(0) } })
    $('#pc', m).onclick = () => end(0)
    m.addEventListener('click', (e) => { if (e.target === m) end(0) })
    const tick = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>'
    Promise.all([api(`/api/series/${seriesId}`), api(`/api/series/${seriesId}/download-plan`).catch(() => null)]).then(([d, plan]) => {
      if (!m.isConnected) return
      let space = plan?.space ?? null                                     // what the server has to spare, or null when it cannot say
      const bytesOf = (k) => (plan?.seasons ?? []).find((x) => String(x.season ?? 'x') === String(k))?.bytes ?? 0
      const size = (b) => (b >= 10 * GIB ? Math.round(b / GIB) : (b / GIB).toFixed(1)) + ' GB'
      const by = new Map()
      for (const e of d.episodes ?? []) { const k = e.season ?? 'x'; (by.get(k) ?? by.set(k, []).get(k)).push(e) }
      const rows = [...by.entries()].sort((a, b) => (a[0] === 'x' ? 1e9 : a[0]) - (b[0] === 'x' ? 1e9 : b[0])).map(([k, list]) => ({
        k, name: k === 'x' ? 'All episodes' : 'Season ' + k, total: list.length,
        ready: list.filter((e) => e.onServer).length, going: list.filter((e) => !e.onServer && e.fileProgress > 0).length,
        watched: list.filter((e) => e.watched && !e.onServer).length,
        todo: list.filter((e) => e.available && !e.watched && !e.onServer).length,
      }))
      const pickable = rows.filter((r) => r.todo > 0)
      const sel = new Set(season !== undefined && pickable.some((r) => r.k === (season ?? 'x')) ? [season ?? 'x'] : pickable.map((r) => r.k))
      const eps = (n) => `${n} episode${n === 1 ? '' : 's'}`
      const note = (r) => !r.todo ? (r.ready ? 'All ready to watch' : r.watched ? 'All watched' : 'Not available yet')
        : [eps(r.total), r.ready ? `${r.ready} ready` : '', r.going ? `${r.going} on the way` : '', `${r.todo} to download`, bytesOf(r.k) > 0 ? `~${size(bytesOf(r.k))}` : ''].filter(Boolean).join(' · ')
      const multi = rows.length > 1
      const opt = (k, title, sub, on, off) => `<button type="button" class="dl-opt${on ? ' on' : ''}" data-k="${k}" aria-pressed="${on}"${off ? ' disabled' : ''}><span class="dl-ck">${tick}</span><span class="dl-t"><b>${title}</b><small>${sub}</small></span></button>`
      const needNow = () => pickable.filter((r) => sel.has(r.k)).reduce((x, r) => x + bytesOf(r.k), 0)
      const draw = () => {
        const all = pickable.length > 0 && pickable.every((r) => sel.has(r.k))
        $('#dopts', m).innerHTML = (multi ? opt('all', 'Whole show', pickable.length ? `${rows.length} seasons · ${eps(pickable.reduce((n, r) => n + r.todo, 0))} to download${plan?.bytes > 0 ? ` · ~${size(plan.bytes)}` : ''}` : 'Everything is already here', all, !pickable.length) : '')
          + rows.map((r) => opt(r.k, r.name, note(r), sel.has(r.k), !r.todo)).join('')
        const n = pickable.filter((r) => sel.has(r.k)).reduce((x, r) => x + r.todo, 0)
        const need = needNow()
        // The room the server has: the choice is held to it here, and the server holds the request to it again.
        const out = space && need > 0 && need > space.room
        const tight = space && need > 0 && !out && need > space.room * 0.6
        $('#dwarn', m).innerHTML = !space || !need ? '' : out
          ? (space.room <= 0 ? `The server has ${size(space.free)} free, but keeps ${size(space.floor)} of the disk empty as a safety margin, so nothing new can download until some is freed.`
            : `This needs about ${size(need)}. The server has ${size(space.free)} free, but keeps ${size(space.floor)} of that empty as a safety margin, so only about ${size(space.room)} is left for downloads. Choose less.`)
          : tight ? `That is most of the room left: about ${size(space.room - need)} will be free afterwards.` : ''
        $('#dwarn', m).className = 'dl-warn' + (out ? ' bad' : tight ? ' warn' : '')
        $('#dwarn', m).hidden = !(out || tight)
        const ok = $('#pok', m)
        // Too big for the room there is: the button stays, and pressing it offers to make room (spaceModal).
        ok.disabled = !n
        ok.textContent = !pickable.length ? 'Nothing to download' : !n ? 'Choose what to download'
          : `Download ${eps(n)}`
        $('#dopts', m).querySelectorAll('.dl-opt').forEach((b) => b.onclick = () => {
          if (b.dataset.k === 'all') { if (all) sel.clear(); else pickable.forEach((r) => sel.add(r.k)) }
          else { const k = b.dataset.k === 'x' ? 'x' : +b.dataset.k; if (sel.has(k)) sel.delete(k); else sel.add(k) }
          const at = b.dataset.k; draw(); $('#dopts', m).querySelector(`.dl-opt[data-k="${at}"]`)?.focus({ preventScroll: true })
        })
      }
      draw()
      /** Whoa there: no room for this. Offer to make some; true when there now is. */
      const makeRoom = async (need) => {
        m.hidden = true
        const again = await spaceModal({ need })
        m.hidden = false
        if (!again || !m.isConnected) { draw(); return false }
        space = (await api(`/api/series/${seriesId}/download-plan`).catch(() => null))?.space ?? space
        draw()
        return !space || need <= space.room
      }
      $('#pok', m).onclick = async () => {
        const need = needNow()
        if (space && need > 0 && need > space.room && !(await makeRoom(need))) return
        const b = $('#pok', m); b.disabled = true; b.textContent = 'Starting…'
        let n = 0
        try {
          if (pickable.every((r) => sel.has(r.k))) n = (await api(`/api/series/${seriesId}/download-all`, {})).episodes
          else for (const k of sel) n += (await api(`/api/series/${seriesId}/download-all`, { season: k === 'x' ? null : k })).episodes
        } catch (e) {
          if (e.space) { if (await makeRoom(e.need || needNow())) return $('#pok', m).click() }
          else flashNote(e.message)
          draw(); return
        }
        end({ n: n || 1, all: pickable.every((r) => sel.has(r.k)), keys: [...sel] })
      }
      ;($('.dl-opt:not([disabled])', m) || $('#pc', m)).focus({ preventScroll: true })
    }).catch((e) => { if (m.isConnected) $('#dopts', m).innerHTML = `<div class="dl-load">${esc(e.message || 'Could not read this show right now.')}</div>` })
    $('#pc', m).focus({ preventScroll: true })
  })
}

/**
 * Out of room. Opened when a download is refused for space: by a person ("Whoa there, tiger!") or by the next episode starting
 * on its own ("We're running low on space"). It shows how full the server is and its best picks to remove -- shows everyone has
 * watched first, then shows done seeding that Flix can fetch (and seed) again later -- and a grown-up can remove them here.
 * Resolves true when the person asks to try again with room made, false when they leave it.
 */
function spaceModal({ need = 0, auto = false, interrupt = false } = {}) {
  return new Promise((done) => {
    const m = document.createElement('div'); m.className = 'pin-modal'
    // interrupt: the episode playing was paused for this, because the next one could not be fetched ahead of time.
    const title = interrupt ? 'Sorry for the interruption' : auto ? 'We’re running low on space' : 'Whoa there, tiger!'
    const lead = interrupt ? 'There’s no room to download your next episode. Make some and it can be ready when this one ends.'
      : auto ? 'The next episode can’t download: the server is nearly full.' : 'There isn’t room on the server for that right now.'
    m.innerHTML = `<div class="pin-box space-box" role="alertdialog" aria-modal="true" aria-labelledby="spt">
      <div class="sp-icon" aria-hidden="true">${auto ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10v4M11 10v4"/></svg>' : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 2 20h20L12 3z"/><path d="M12 10v4M12 17h.01"/></svg>'}</div>
      <b id="spt">${esc(title)}</b><p class="sp-lead">${esc(lead)}</p>
      <div class="sp-meter" id="spm"></div>
      <div class="sp-list" id="spl"><div class="dl-load">Looking for what can go…</div></div>
      <div class="row-form"><button type="button" class="btn" id="pc">Not now</button><button type="button" class="btn primary" id="pok" disabled>${interrupt ? 'Get the next episode' : auto ? 'Try again' : 'Download it'}</button></div></div>`
    // Into the fullscreen player when there is one: added to the page under it, it sat out of sight behind the opening's
    // streaks, and only showed once the player was left.
    ;(document.fullscreenElement || document.body).appendChild(m)
    m.classList.add('sp-modal')
    let closing = null, removed = false
    const end = (v) => { if (!m.isConnected) return; clearTimeout(closing); document.removeEventListener('keydown', onKey, true); m.remove(); done(v) }
    $('#pc', m).onclick = () => end(false)
    $('#pok', m).onclick = () => end(true)
    m.addEventListener('click', (e) => { if (e.target === m) end(false) })
    // On the document, not the box: removing a show takes its button (and the focus) away, and a key pressed then went to
    // the page under the box, so Back and Escape did nothing and the box could not be left. Focus that has fallen out of
    // the box is put back in it.
    const onKey = (e) => {
      if (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') { e.preventDefault(); e.stopImmediatePropagation(); end(false); return }
      if (!m.contains(document.activeElement)) { e.preventDefault(); e.stopImmediatePropagation(); (($('#pok', m)?.disabled ? null : $('#pok', m)) || $('[data-rm]:not(:disabled)', m) || $('#pc', m))?.focus({ preventScroll: true }) }
    }
    document.addEventListener('keydown', onKey, true)
    const size = (b) => b >= TIB ? (b / TIB).toFixed(b >= 10 * TIB ? 0 : 1).replace(/\.0$/, '') + ' TB' : (b >= 10 * GIB ? Math.round(b / GIB) : (b / GIB).toFixed(1)) + ' GB'
    const eps = (n) => `${n} episode${n === 1 ? '' : 's'}`
    const meter = (sp) => {
      if (!sp) { $('#spm', m).hidden = true; return }
      const used = Math.max(0, sp.total - sp.free), pctUsed = Math.min(100, (used / sp.total) * 100), needPct = Math.min(100 - pctUsed, (need / sp.total) * 100)
      const fits = need > 0 ? sp.room >= need : sp.room > 0
      $('#spm', m).innerHTML = `<div class="sp-bar"><i style="width:${pctUsed.toFixed(1)}%"></i>${need ? `<em style="left:${pctUsed.toFixed(1)}%;width:${needPct.toFixed(1)}%"></em>` : ''}</div>
        <div class="sp-nums"><span>${size(sp.free)} free of ${size(sp.total)}</span>${need ? `<span class="${fits ? 'ok' : 'bad'}">${fits ? 'Room enough now' : `Needs ${size(need)}`}</span>` : ''}</div>`
      $('#pok', m).disabled = !fits
      return fits
    }
    const draw = (r) => {
      const fits = meter(r.space)
      // Room enough now: the box says so for a moment and closes by itself, and the episode carries on (the same as pressing
      // the button). Brian: "once you have enough space it should just close ... and then start downloading the episode".
      // Only after something was removed here: room at the first look means the server and its advice disagree, and closing
      // then would bring the box straight back.
      if (fits && removed) {
        m.classList.add('sp-done')
        $('#spl', m).innerHTML = `<div class="sp-ready">${I.check}<span>${interrupt ? 'Room made. Getting your next episode' : 'Room made. Starting your episode'}</span></div>`
        $('#pok', m).focus({ preventScroll: true })
        closing = setTimeout(() => end(true), 1100)
        return
      }
      const list = $('#spl', m)
      if (!r.shows.length) { list.innerHTML = `<div class="sp-none">Nothing can safely go yet: everything here is still seeding, or someone is partway through it.</div>`; ((fits && $('#pok', m)) || $('#pc', m)).focus({ preventScroll: true }); return }
      list.innerHTML = `<div class="sp-h">${fits ? 'Room enough now. More you could clear' : 'Top picks to remove'}</div>` + r.shows.map((x, i) => `<div class="sp-item" data-i="${i}">
          <span class="sp-pic"><img src="/api/art/${x.seriesId}/poster?w=342" alt="" onerror="this.remove()"></span>
          <span class="sp-t"><b>${esc(x.name)}</b><small>${x.tier === 'watched' ? 'Everyone has watched it' : `Done seeding · Flix can fetch it again${x.waiting.length ? ` · not watched yet by ${esc(x.waiting.join(', '))}` : ''}`}</small><small class="sp-sz">${size(x.bytes)} · ${eps(x.episodes)}</small></span>
          ${r.canFree ? `<button type="button" class="btn sm" data-rm="${i}">Remove</button>` : ''}</div>`).join('')
        + (r.canFree ? '' : '<div class="sp-none">Ask a grown-up to remove one of these.</div>')
      list.querySelectorAll('[data-rm]').forEach((b) => b.onclick = async () => {
        const x = r.shows[+b.dataset.rm], row = b.closest('.sp-item')
        b.disabled = true; b.textContent = 'Removing…'
        try {
          const res = await api('/api/space/free', { seriesId: x.seriesId, tier: x.tier })
          row.classList.add('gone'); removed = true
          flashNote(`${x.name} removed · ${size(res.freed)} freed`)
          // the focus goes to the next thing to press, not to the page under the box with the button just taken away
          ;($('[data-rm]:not(:disabled)', m) || $('#pc', m)).focus({ preventScroll: true })
          setTimeout(() => load(), 320)
        } catch (e) { b.disabled = false; b.textContent = 'Remove'; flashNote(e.message) }
      })
      ;((fits && $('#pok', m)) || $('[data-rm]', m) || $('#pc', m)).focus({ preventScroll: true })
    }
    const load = () => api('/api/space/advice?need=' + Math.round(need)).then((r) => { if (m.isConnected) draw(r) })
      .catch((e) => { if (m.isConnected) $('#spl', m).innerHTML = `<div class="sp-none">${esc(e.message)}</div>` })
    load()
    $('#pc', m).focus({ preventScroll: true })
  })
}

/** A yes/no box for something that cannot be undone. Resolves true only on the confirming button. Uses the PIN box's
    frame, so the remote's focus stays inside it and Android's Back closes it. */
function askConfirm({ title, body, confirm }) {
  return new Promise((done) => {
    const m = document.createElement('div'); m.className = 'pin-modal'
    m.innerHTML = `<div class="pin-box confirm-box" role="alertdialog" aria-modal="true" aria-labelledby="cft"><b id="cft">${esc(title)}</b><div class="confirm-body">${body}</div>
      <div class="row-form"><button type="button" class="btn" id="pc">Cancel</button><button type="button" class="btn danger" id="pok">${esc(confirm)}</button></div></div>`
    ;(document.fullscreenElement || document.body).appendChild(m)
    const end = (v) => { m.remove(); done(v) }
    $('#pc', m).onclick = () => end(false)
    $('#pok', m).onclick = () => end(true)
    m.addEventListener('click', (e) => { if (e.target === m) end(false) })
    m.addEventListener('keydown', (e) => { if (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') { e.preventDefault(); end(false) } })
    $('#pc', m).focus()
  })
}

/** The player's keys, in the PIN box's frame (so Escape and a click outside close it). */
function showShortcuts() {
  const keys = [['/', 'Search'], ['Space or K', 'Play / pause'], ['← or J', 'Back 10 seconds'], ['→ or L', 'Forward 10 seconds'], ['0 to 9', 'Jump to 0% … 90% of the episode'], ['F', 'Full screen'], ['Z', 'Fill the screen / fit it'], ['Esc', 'Leave the player']]
  const m = document.createElement('div'); m.className = 'pin-modal'
  m.innerHTML = `<div class="pin-box keys-box" role="dialog" aria-modal="true" aria-labelledby="kst"><b id="kst">Keyboard shortcuts</b>
    <dl class="keys">${keys.map(([k, d]) => `<dt>${k.split(' or ').map((x) => `<kbd>${esc(x)}</kbd>`).join(' or ')}</dt><dd>${esc(d)}</dd>`).join('')}</dl>
    <div class="row-form"><button type="button" class="btn" id="pc">Close</button></div></div>`
  document.body.appendChild(m)
  const end = () => m.remove()
  $('#pc', m).onclick = end
  m.addEventListener('click', (e) => { if (e.target === m) end() })
  m.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); end() } })
  $('#pc', m).focus()
}

function joinView(token) {
  return () => {
    top.hidden = true
    app.innerHTML = `<div class="auth-wrap"><div class="auth"><div class="brand">${I.logo}<span>Flix</span></div><h1 style="text-align:center">Signing you in…</h1><p class="dim" style="text-align:center;margin:0" id="jm">One moment.</p></div></div>`
    api('/api/join', { token }).then(async (r) => { me = r.user; await rememberProfile(); markPicked(); goHome() })
      .catch((e) => { $('.auth h1').textContent = 'That link didn’t work'; $('#jm').textContent = e.message; $('.auth').insertAdjacentHTML('beforeend', '<a class="btn primary" style="width:100%;display:block;text-align:center;box-sizing:border-box" href="#/signin">Sign in with a password</a>') })
  }
}

/* ---------- auth ---------- */
function authView(needsSetup) {
  return () => {
    app.innerHTML = `<div class="auth-wrap"><form class="auth" method="post"><div class="brand">${I.logo}<span>Flix</span></div>
      <h1 style="text-align:center">${needsSetup ? 'Create the admin account' : 'Welcome back'}</h1>
      <input class="field" name="name" placeholder="Username" autocomplete="username" value="${esc(signinHint)}" required>
      <input class="field" name="password" type="password" placeholder="${needsSetup ? 'Password' : 'Password (kids: their PIN, or leave empty)'}" autocomplete="${needsSetup ? 'new-password' : 'current-password'}" ${needsSetup ? 'required minlength="8" aria-describedby="pwh"' : ''}>${needsSetup ? '<p class="dim sm auth-hint" id="pwh">At least 8 characters. You add the rest of the family after this, in Settings.</p>' : ''}
      <button class="btn primary" style="width:100%">${needsSetup ? 'Create account' : 'Sign in'}</button><div class="err" id="err" role="alert"></div></form></div>`
    // OK on the username moves on to the password rather than submitting half a form (a remote's keyboard ends with OK).
    const form = app.querySelector('form.auth'), nameIn = form.querySelector('input[name=name]'), passIn = form.querySelector('input[name=password]')
    nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && nameIn.value.trim() && !passIn.value) { e.preventDefault(); passIn.focus() } })
    // A television starts on the first empty field, so typing can begin straight away.
    if (isTv) (nameIn.value ? passIn : nameIn).focus()
    // Bound to the sign-in form itself: the header's search form comes first in the document, and binding the first form
    // left this one with no handler, so the browser sent the password in the address (B1).
    form.onsubmit = async (e) => {
      e.preventDefault()
      const f = new FormData(form)
      try {
        await api(needsSetup ? '/api/signup' : '/api/login', { name: f.get('name'), password: f.get('password') })
        me = (await api('/api/me')).user; await rememberProfile(); markPicked(); goHome()
      } catch (err) { form.querySelector('#err').textContent = err.message; form.classList.remove('shake'); void form.offsetWidth; form.classList.add('shake') }
    }
  }
}

/* ---------- home ---------- */
/** Who a star score came from: IMDb when OMDb had it, else TMDB's or TVmaze's own audience score. */
const SCORE_NAME = { imdb: 'IMDb', tmdb: 'TMDB', tvmaze: 'TVmaze' }
const tile = (s, i) => `<a class="tile rise" style="--i:${Math.min(i, 12)}" href="#/series/${s.id}">${art(s.poster, s.name)}${s.hasNew ? '<span class="new-badge upd">New episode</span>' : s.isNew ? '<span class="new-badge">New</span>' : ''}<div class="tt">${esc(s.name)}</div>${s.score || s.leechers ? `<div class="ts">${[s.score ? `<span class="star" title="Rating">★ ${s.score.toFixed(1)}</span>` : '', s.leechers ? `${s.leechers} leeching` : ''].filter(Boolean).join(' · ')}</div>` : ''}</a>`
const contTile = (c, i) => `<button class="tile rise" style="--i:${Math.min(i, 12)}" data-s="${c.seriesId}" data-season="${c.season ?? ''}" data-label="${esc(c.label)}">
  <div style="position:relative">${art(c.poster, c.series)}${c.next ? '' : `<div class="prog"><b style="width:${pct(c.position, c.duration)}%"></b></div>`}</div><div class="tt">${esc(c.series)}</div><div class="ts">${c.next ? 'Up next · ' : ''}${esc(epName(c.label))}</div></button>`

/** A season pack others have finished that will be removed in a few days unless someone keeps it. */
const leavingTile = (l, i) => {
  const days = Math.max(1, Math.ceil((l.leavesAt - Date.now() / 1000) / 86400))
  return `<a class="tile rise" style="--i:${Math.min(i, 12)}" href="#/series/${l.seriesId}">${art(l.poster, l.series)}<div class="tt">${esc(l.series)}</div><div class="ts">${esc(epName(l.label))} · leaves in ${days} day${days === 1 ? '' : 's'}</div></a>`
}
function rowShell(inner, cls = '', attrs = '') {
  return `<div class="rowwrap"><button class="arrow l" aria-label="Scroll left">${I.back}</button><div class="row-scroll${cls ? ' ' + cls : ''}"${attrs}>${inner}</div><button class="arrow r" aria-label="Scroll right">${I.next}</button></div>`
}
const rowOf = (items, html) => rowShell(items.map(html).join(''))

/* ---------- the Queue: what to resume, what is downloaded, and what to watch next ---------- */
/** A Keep watching card's banner: the 640px copy the server keeps (BANNER_WIDTHS in art.ts) wherever that is sharp enough
    for a card 246-450px wide, the 1280px original only on a dense screen; the television always takes the 640px one. */
const wideSrc = (id) => {
  const b = `/api/art/${id}/banner`
  return isTv ? `src="${b}?w=640"` : `src="${b}?w=640" srcset="${b}?w=640 640w, ${b} 1280w" sizes="(max-width: 640px) 246px, 450px"`
}
/** The show to resume, wide: its banner (its poster when it has none), a play button, and how much is left. */
const wideTile = (c, i) => {
  const left = c.next ? 'Up next' : `${Math.max(1, Math.ceil(((c.duration || 0) - (c.position || 0)) / 60))} min left`
  return `<button class="tile wide rise" style="--i:${Math.min(i, 12)}" data-s="${c.seriesId}" data-season="${c.season ?? ''}" data-label="${esc(c.label)}">
  <div class="poster ph" style="--h:${hue(c.series)}"><span class="ph-t">${esc(c.series)}</span><img class="fade" loading="lazy" decoding="async" ${wideSrc(c.seriesId)} alt="" onload="this.classList.add('in')" onerror="if(this.dataset.f){this.remove()}else{this.dataset.f=1;this.removeAttribute('srcset');this.src='${esc(c.poster)}'}">
    <span class="wide-pill">${left}</span><span class="wide-play">${I.play}</span>${c.next ? '' : `<div class="prog"><b style="width:${pct(c.position, c.duration)}%"></b></div>`}</div>
  <div class="tt">${esc(c.series)}</div><div class="ts">${esc(epName(c.label))}</div></button>`
}
/** A tile in the Queue. The add / remove button sits beside the tile, not in it: a link cannot hold a button. */
const qcard = (inner, id, kind = '') => `<div class="qcard${kind ? ' ' + kind : ''}" data-id="${id}">${inner}${kind ? `<button class="qact" aria-label="Download this show" title="Download">${I.plus}</button>` : ''}</div>`
const QUEUE_SUGGESTIONS = 8

/**
 * What the Queue holds. Suggestions are the home screen's own picks, so nothing new is worked out here: "Picked for you" when
 * the viewer has a taste, else "Because you watched", else the first row of what is popular. Whatever row they come from
 * is not drawn again lower down (`used` says which), so a show is still on the screen once. A viewer with nothing to resume
 * and nothing on their list gets no Queue: the rows below are all there is to show.
 */
function queueOf(cont, home) {
  const list = home.myList ?? [], ready = home.ready ?? []
  if (!cont.length && !ready.length) return null
  let pool = [], title = 'Suggested for you', used = null
  if (home.picked?.length) { pool = home.picked; used = 'picked' }
  else if (home.because?.series?.length) { pool = home.because.series; title = `Because you ${home.because.liked ? 'liked' : 'watched'} ${home.because.name}`; used = 'because' }
  else if (home.sections?.[0]?.series?.length) { pool = home.sections[0].series; title = home.sections[0].title; used = 'section' }
  const have = new Set([...list.map((s) => s.id), ...ready.map((s) => s.id), ...cont.map((c) => c.seriesId)])
  // What the most peers are downloading comes first (the server holds these shows back from every other row): seeding them is
  // how the ratio grows. With no peer counts yet the usual picks stand in.
  if (home.grab?.length) { pool = home.grab; title = 'Most wanted right now'; used = null }
  pool = pool.filter((s) => !have.has(s.id))
  return { resume: cont, ready: [...ready], list: [...list], sugg: pool.slice(0, QUEUE_SUGGESTIONS), pool: pool.slice(QUEUE_SUGGESTIONS), title, used }
}
function queueHtml(st) {
  // Rails, like every other row on this screen: a name, then cards you swipe or arrow along, left to right. Keep watching leads
  // with wide cards (the picture, how much is left and a play button), then what is ready to play, then the suggestions as
  // plain tiles. Downloading is done from a show's own page (its Download button opens the sheet), not from here.
  const group = (name, cards, k = '', hide = false, wide = false) => `<section class="qsec"${k ? ` data-k="${k}"` : ''}${hide ? ' hidden' : ''}><h2 class="sec">${name}</h2>${rowShell(cards.join(''), 'qgrid' + (wide ? ' qwide' : ''), k ? ` data-k="${k}"` : '')}</section>`
  const resume = st.resume.map((c, i) => qcard(wideTile(c, i), c.seriesId).replace('class="qcard"', 'class="qcard wide"'))
  const ready = st.ready.map((s, i) => qcard(tile(s, i), s.id))
  return `<div class="queue-wrap">${resume.length ? group('Keep watching', resume, '', false, true) : ''}${ready.length ? group('Ready to watch', ready) : ''}`
    + group(st.title, st.sugg.map((s, i) => qcard(tile(s, st.resume.length + i), s.id)), 'sugg', !st.sugg.length) + '</div>'
}
function wireRows(root) {
  const io = 'IntersectionObserver' in window && !rmq.matches ? new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target) } }), { rootMargin: '0px 0px -8% 0px' }) : null
  // Every row is measured before any of them is changed. Measuring a row straight after changing the one before it made the
  // browser lay the whole page out again for each row -- twice a row, twenty-odd rows, on the press that draws Home: a quarter
  // to half a second on a television or a phone, every time Home was drawn.
  const rows = [...root.querySelectorAll('.rowwrap')].map((w) => {
    const sc = $('.row-scroll', w), l = $('.arrow.l', w), r = $('.arrow.r', w)
    l.onclick = () => sc.scrollBy({ left: -sc.clientWidth * 0.85, behavior: smooth() })
    r.onclick = () => sc.scrollBy({ left: sc.clientWidth * 0.85, behavior: smooth() })
    const measure = () => ({ start: sc.scrollLeft < 8, end: sc.scrollLeft + sc.clientWidth >= sc.scrollWidth - 8 })
    const apply = ({ start, end }) => { l.classList.toggle('off', start); r.classList.toggle('off', end); w.classList.toggle('more', !end) }
    // Once a frame at most: a swipe fires scroll far more often than that, and each call reads the row's layout.
    let queued = false
    sc.addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; apply(measure()) }) } }, { passive: true })
    return { w, measure, apply }
  })
  const seen = rows.map(({ w, measure }) => ({ ...measure(), top: w.getBoundingClientRect().top }))
  rows.forEach(({ w, apply }, i) => {
    apply(seen[i])
    // Rows already on screen use the normal rise; rows further down cascade in when scrolled to.
    if (io && seen[i].top > innerHeight * 0.9) { w.classList.add('reveal'); io.observe(w); const h = w.previousElementSibling; if (h?.matches('h2.sec')) { h.classList.add('rv'); io.observe(h) } }
  })
  root.querySelectorAll('.tile[data-s]').forEach((b) => b.onclick = () => go(`#/play/${b.dataset.s}/${b.dataset.season || 'x'}/${encodeURIComponent(b.dataset.label)}`))
}

/* ---------- the soft "Leaving soon" prompt ---------- */
const LP_KEY = 'flix.leaving.asked'
const lpAsked = () => { try { return new Set(JSON.parse(sessionStorage.getItem(LP_KEY) || '[]')) } catch { return new Set() } }
/** Remember which downloads were already put to this person, for this session only: it asks once, then keeps quiet. */
function lpMark(ids) { try { const s = lpAsked(); ids.forEach((i) => s.add(i)); sessionStorage.setItem(LP_KEY, JSON.stringify([...s])) } catch { /* ignore */ } }
const lpDays = (l) => { const d = Math.max(1, Math.ceil((l.leavesAt - Date.now() / 1000) / 86400)); return d === 1 ? 'gone tomorrow' : `${d} days left` }

/**
 * A card at the top of Home that asks, once a session, about downloads on their way out: keep one, or say it can go.
 * Deliberately not a modal -- no backdrop, no focus trap, the rest of Home stays usable -- because a jarring dialog in
 * front of the interface is what makes people dismiss it without reading. "Not now" and Escape quiet it until tomorrow.
 */
function leavingPromptPick(items) {
  const asked = lpAsked()
  return items.filter((l) => !asked.has(l.torrentId)).slice(0, 3)
}

function leavingPrompt(show) {
  if (!show.length) return ''
  return `<section class="lp rise" id="lp" role="group" aria-labelledby="lp-t">
    <div class="lp-head"><h2 id="lp-t">Leaving soon</h2><button class="lp-x" id="lp-x" aria-label="Not now">×</button></div>
    <p class="lp-sub">${show.length === 1 ? 'This is' : 'These are'} on the server, but nobody here has opened ${show.length === 1 ? 'it' : 'them'} yet. Keep ${show.length === 1 ? 'it' : 'one'} for later, or let it go to free up space. If nobody keeps ${show.length === 1 ? 'it' : 'one'}, it is removed when its days run out.</p>
    <ul class="lp-list">${show.map((l) => `<li data-t="${l.torrentId}">
      <a class="lp-name" href="#/series/${l.seriesId}">${esc(l.series || l.label || 'This download')}${l.season ? ' · S' + l.season : ''}</a>
      <span class="lp-when">${lpDays(l)}</span>
      <span class="lp-acts"><button class="btn lp-keep" data-t="${l.torrentId}">Keep it</button>
      <button class="btn lp-go" data-t="${l.torrentId}">Let it go</button></span>
    </li>`).join('')}</ul>
  </section>`
}

/** The Leaving soon card's buttons: one tap records the answer and the line then says what happened. */
function wireLeavingPrompt() {
  const lp = $('#lp')
  if (!lp) return
  const ids = [...lp.querySelectorAll('li[data-t]')].map((li) => Number(li.dataset.t))
  const say = (li, text) => { li.className = 'lp-done'; li.innerHTML = `<span class="lp-name">${esc(text)}</span>` }
  const act = async (btn, path, done) => {
    const li = btn.closest('li'), t = Number(li.dataset.t)
    btn.disabled = true
    try { await api(path, { torrentId: t }); lpMark([t]); done(li) } catch (e) { btn.disabled = false; say(li, e.message || 'That did not work') }
  }
  lp.querySelectorAll('.lp-keep').forEach((b) => { b.onclick = () => act(b, '/api/leaving/keep', (li) => say(li, 'Kept — it stays while you are watching it')) })
  lp.querySelectorAll('.lp-go').forEach((b) => { b.onclick = () => act(b, '/api/leaving/let-go', (li) => say(li, 'Noted — it goes once everyone is done and it has seeded')) })
  const close = () => { lpMark(ids); lp.remove() }
  const x = $('#lp-x')
  if (x) x.onclick = close
  lp.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close() } })
}

async function homeView(q, local = false, signal) {
  const [list, home, leaving] = await Promise.all([
    q ? api('/api/series?q=' + encodeURIComponent(q) + (local ? '&local=1' : ''), null, 'GET', 0, signal) : { series: [] },
    // `q` is null on the home page and '' when a search is cleared: both draw the home rows, so only a real search skips them.
    q ? { hero: null, sections: [] } : api('/api/home'),
    q ? { items: [] } : api('/api/leaving').catch(() => ({ items: [] })),
  ])
  // The rows to resume come with the home screen now; a server from before that is asked for them on their own.
  const cont = q ? { items: [] } : home.continue ? { items: home.continue } : await api('/api/continue')
  const series = q ? list.series : []
  const featured = q ? null : home.hero // the billboard: top trending show, else the newest streaming original
  const items = cont.items
  const listIds = new Set(home.listIds ?? [])
  // What a search draws, so live search can tell when a newer answer would draw the same page again.
  const key = q ? q + '\n' + series.map((s) => s.id).join(',') : ''
  return Object.assign(() => {
    let html = ''
    // Titles the card asks about are not repeated as a row beneath it.
    const lpShow = q ? [] : leavingPromptPick(leaving.items)
    const lpIds = new Set(lpShow.map((l) => l.torrentId))
    if (!q && featured) {
      const s = featured
      html += `<section class="hero"><div class="bd" id="hbd"></div><div class="hero-in pad"><div class="eyebrow rise">Featured</div>
        <h1 class="rise" style="--i:1">${esc(s.name)}</h1><div class="hmeta rise" id="hmeta" style="--i:2"></div><p class="hov rise wait" id="hov" style="--i:2"></p>
        <div class="actions rise" style="--i:3"><a class="btn primary" id="hwatch" href="#/series/${s.id}">${I.play} <span>Watch now</span></a>
        ${isTv ? '' : `<a class="btn" href="#/series/${s.id}">${I.info} Details</a>`}</div></div></section>`
    } else html += '<div class="page-top"></div>'
    html += '<div class="pad">'
    if (lpShow.length) html += leavingPrompt(lpShow)
    // The featured show is never one being resumed (the server keeps it out), so every show to resume is in this row.
    // Keep watching, Ready to watch and the picks are a rail each (see queueOf); without a Queue the picks keep their own row.
    const queue = q ? null : queueOf(items, home)
    if (queue) html += queueHtml(queue)
    // Whatever the Queue holds (or could fill in with) is drawn nowhere else on the screen: not in Leaving soon, not in Discover.
    const inQueue = new Set(queue ? [...queue.resume.map((c) => c.seriesId), ...queue.ready.map((s) => s.id), ...queue.list.map((s) => s.id), ...queue.sugg.map((s) => s.id), ...queue.pool.map((s) => s.id)] : [])
    // Shows they finished that have a new episode or season out: back on the screen, under the Queue, badged (see /api/home).
    if (!q && home.returning?.length) html += `<h2 class="sec">New episodes</h2>${rowOf(home.returning, tile)}`
    const leavingRow = leaving.items.filter((l) => !lpIds.has(l.torrentId) && !inQueue.has(l.seriesId))
    if (!q && leavingRow.length) html += `<h2 class="sec">Leaving soon</h2>${rowOf(leavingRow, leavingTile)}`
    if (!q && !queue && home.picked?.length) html += `<h2 class="sec">Picked for you</h2>${rowOf(home.picked, tile)}`
    if (!q && home.because && queue?.used !== 'because') html += `<h2 class="sec">Because you ${home.because.liked ? 'liked' : 'watched'} ${esc(home.because.name)}</h2>${rowOf(home.because.series, tile)}`
    if (q) {
      // Live search draws this page again with every answer. Tiles that rise in each time would flash on every letter, so
      // after the first showing of the results they simply appear.
      const again = !!document.querySelector('#app .grid')
      const tiles = series.map(tile).join('')
      html += `<h2 class="sec" style="margin-top:0" data-live="${esc(key)}">Results for “${esc(q)}” <span class="dim" style="font-weight:500;font-size:.7em">${series.length ? series.length + (series.length === 1 ? ' show' : ' shows') : ''}</span></h2>` +
        (series.length ? `<div class="grid">${again ? tiles.replaceAll('tile rise"', 'tile"') : tiles}</div>`
          : `<div class="empty fill">No shows match “${esc(q)}”.<br><span class="dim" style="font-size:14px">Check the spelling, or browse everything Flix has.</span><div class="empty-acts"><a class="btn" href="#/">Clear search</a><a class="btn primary" href="#/" id="tobrowse">Browse all shows</a></div></div>`)
    }
    else {
      // Defaulted, not assumed: a home answer without its rows (an older server, or a kept page) drew the billboard over nothing.
      for (const [i, sec] of (home.sections ?? []).entries()) if (!(queue?.used === 'section' && i === 0)) html += `<h2 class="sec">${esc(sec.title)}</h2>${rowOf(sec.series, tile)}`
      // Discover: the whole library, behind the few rows picked above. The filters are a fetch each rather than a page of
      // their own, so a filtered view cannot be lost to a Back press and the router needs no new route for it.
      // Discover: the whole library, behind the rows picked above, as a row per genre in trending order on a band of its own,
      // so it reads as a different place from the rows above it. Filled by one request once the page is up.
      html += `<section id="disc" class="disc-band"><div class="disc-head"><h2 class="disc-title">Discover</h2><span class="disc-sub">Trending in every genre</span></div><div id="discrows"><div class="disc-wait" aria-hidden="true"></div></div></section>`
      if (!home.sections?.length && !home.myList?.length && !home.because && !home.picked) html += `<div class="empty fill">${home.checking ? `Checking ${home.checking} show${home.checking === 1 ? '' : 's'} with BroadcasTheNet. Only English-language shows whose whole first season is available are listed, so this fills in over the next few minutes.` : 'Nothing here yet. The home screen shows rows of ten from HBO, Crave, Showcase, Netflix, Disney+, Apple TV+ and Paramount+ as Flix learns which service each show is on; search finds everything else.'}</div>`
    }
    html += '</div>'
    app.innerHTML = html
    wireRows(app)
    const drows = $('#discrows')
    const fillDisc = (d) => {
      // What the Queue already holds is not offered again here, as before; a row left with too little to scroll is dropped.
      const rows = (d.rows ?? []).map((r) => ({ ...r, series: r.series.filter((x) => !inQueue.has(x.id)) })).filter((r) => r.series.length >= 3)
      const disc = $('#disc')
      if (!rows.length) { if (disc && !disc.hidden) { disc.hidden = true; centerFills() } return }
      // A row holds the genre's first 30; when the genre has more, its heading leads to all of them (genreView).
      // On a television it is the row's last card instead: a remote moving down the rows would otherwise stop on a link at the
      // far right of each heading before reaching the row under it.
      drows.innerHTML = rows.map((r) => {
        const more = (r.total ?? 0) > r.series.length, href = `#/genre/${encodeURIComponent(r.genre)}`, label = `See all ${r.total} ${esc(r.genre)} shows`
        return `<h2 class="sec sec-row">${esc(r.genre)}${more && !isTv ? `<a class="sec-more" href="${href}" aria-label="${label}">See all ${r.total}${I.next}</a>` : ''}</h2>` +
          rowShell(r.series.map(tile).join('') + (more && isTv ? `<a class="see-all" href="${href}" aria-label="${label}"><b>See all</b><span>${r.total} ${esc(r.genre)} shows</span>${I.next}</a>` : ''))
      }).join('')
      wireRows(drows)
    }
    // Drawn with the page from the last answer when there is one (discKept), so Home is its full height from the start: Back
    // to a show in Discover lands where it left, with the highlight on it, and a quiet redraw no longer collapses the band to
    // its placeholder and grows it again. The library is asked again only once that answer is a minute old.
    if (drows) {
      const who = me?.id ?? null, kept = discKept?.who === who ? discKept : null
      if (kept) fillDisc(kept.d)
      if (!kept || Date.now() - kept.at > DISC_FRESH_MS) fetch('/api/discover?rows=1').then((r) => (r.ok ? r.text() : null)).catch(() => null).then((text) => {
        let d = null
        try { d = text == null ? null : JSON.parse(text) } catch { /* not an answer */ }
        if (!d) { if (!kept && drows.isConnected) drows.innerHTML = '<div class="empty">Could not read the library just now.</div>'; return }
        if (kept && text === kept.text) { kept.at = Date.now(); return } // nothing new: what is on screen stays as it is
        discKept = { who, at: Date.now(), d, text }
        if (!drows.isConnected) return
        // Redrawn under the highlight: the same row and place in it, as a quiet redraw does.
        const st = drows.contains(document.activeElement) ? captureView() : null
        fillDisc(d)
        if (st) restoreView(st)
        else payRestore() // a Back that arrived before the rows did lands now
      })
    }
    wireLeavingPrompt()
    const tb = $('#tobrowse'); if (tb) tb.onclick = () => { try { sessionStorage.setItem('flix.toDisc', '1') } catch { /* ignore */ } }
    let toDisc = false; try { toDisc = sessionStorage.getItem('flix.toDisc') === '1'; sessionStorage.removeItem('flix.toDisc') } catch { /* ignore */ }
    if (!q && toDisc) requestAnimationFrame(() => $('#disc')?.scrollIntoView({ block: 'start', behavior: 'instant' }))
    // A television left alone on the home screen shows the top shows' artwork after a while, one at a time, instead of
    // rows of stills for ever. Any input ends it; it never runs at all with reduced motion turned on.
    artShow?.stop?.()
    const art = (artShow = artSlideshow(likelyFirst(home, featured)))
    const beforeCleanup = cleanup
    cleanup = () => { beforeCleanup?.(); art?.stop?.(); if (artShow === art) artShow = null }
    const hs = !q && featured
    // A remote starts on the billboard's Watch now: one press of OK plays, one press of Down goes to the first row.
    if (isTv && hs && !document.activeElement?.closest?.('#app')) $('.hero .btn.primary')?.focus({ preventScroll: true })
    if (hs) backdrop($('#hbd'), `/api/art/${hs.id}/banner`, `/api/art/${hs.id}/poster`, null, hs.name)
    if (hs) {
      const stopTrailer = heroTrailer($('.hero'), hs.id)
      if (stopTrailer) { const prev = cleanup; cleanup = () => { prev?.(); stopTrailer() } }
    }
    // The billboard's details and its episode. The home answer carries them (heroDetailOf): drawn with the page, and the
    // show's own answer is not asked for at all. Only when this device has just played an episode of it that the server may
    // not have heard about yet (freshCurrent), or from a server whose home answer has no such field, do they come from the
    // show itself, after the page has drawn: Play should start the same episode the show page's Resume would.
    const paintHero = (sd, resume, ep) => {
      if (!$('#hwatch')) return
      const bits = [sd.rating && sd.rating !== 'Unrated' ? `<span class="chip">${esc(sd.rating)}</span>` : '', Number.isFinite(sd.score) && sd.score ? `<span class="star">★ ${esc(sd.score.toFixed(1))}</span>` : '', sd.year ? `<span>${esc(sd.year)}</span>` : '', sd.genres?.length ? `<span>${esc(sd.genres.slice(0, 3).join(' · '))}</span>` : '']
      $('#hmeta').innerHTML = bits.filter(Boolean).join('')
      $('#hov').textContent = sd.overview || ''; $('#hov').classList.remove('wait')
      if (ep) { const w = $('#hwatch'); w.href = playHref(hs.id, ep); $('span', w).textContent = `${resume ? 'Resume' : 'Play'} ${epShort(ep)}` }
    }
    // Asked once per visit to Home: the draw from the page's last visit and the quiet redraw after it (and every letter of a
    // cleared search) share the answer, and the last one fills the billboard at once while the fresh one is on its way.
    const fillHero = ({ series: sd, episodes, current: told } = {}) => {
      // A kept answer that is not a whole show answer (an older shape, a show page's partial fill-in) is passed over: throwing
      // here took the whole Home draw down with it, and Back landed at the top of the page.
      if (!sd || !Array.isArray(episodes) || !$('#hwatch')) return
      const { resume, hero: ep } = nextEpisode(episodes, freshCurrent(hs.id, told))
      paintHero(sd, resume, ep)
    }
    const det = hs ? heroDetailOf(hs) : null
    if (det && freshCurrent(hs.id, null) == null) paintHero(det.series, det.resume, det.ep)
    else if (hs) {
      const who = me?.id ?? null, kept = heroKept?.who === who && heroKept.id === hs.id ? heroKept : null
      let last = kept?.d
      if (!last) try { last = JSON.parse(pageCache.get(cacheKey('/api/series/' + hs.id)) ?? 'null') } catch { /* none kept */ }
      if (last) fillHero(last)
      else if (det) paintHero(det.series, det.resume, det.ep) // the summary at once; Play follows from the show's own answer
      if (!kept || kept.nav !== navToken) {
        const mine = (heroKept = { who, id: hs.id, nav: navToken, d: last })
        api('/api/series/' + hs.id).then((d) => { mine.d = d; if (heroKept === mine) fillHero(d) }).catch(() => { $('#hov')?.classList.remove('wait') })
      }
    }
  }, { key, checking: q ? list.checking ?? 0 : 0 })
}
/** The last Discover answer, as its text and as read, for the profile that asked (see homeView). */
let discKept = null
const DISC_FRESH_MS = 60_000
/** The billboard show's own answer, and the visit to Home (navToken) it was asked for in. */
let heroKept = null
/**
 * The billboard show's summary and Play button as /api/home carries them (I10), read into what the billboard draws:
 * { series: { overview, rating, score, year, genres }, resume, ep }, or null when the answer has none (a server from before
 * it), and the billboard then asks the show itself. Every name the home answer uses is read here and nowhere else:
 *   hero.detail                   the block (HERO_DETAIL)
 *   .overview .rating .score .year .genres
 *   .label    "Resume" or "Play"  (or .resume: true/false)
 *   .episode  { season, episode, label }, the episode the button starts (none: nothing to play, the button opens the show)
 */
const HERO_DETAIL = 'detail'
function heroDetailOf(hero) {
  const d = hero?.[HERO_DETAIL]
  // `filling`: the server has not looked the show's details up yet, so the block has no summary; the show's own answer does.
  if (!d || typeof d !== 'object' || d.filling) return null
  const e = d.episode && typeof d.episode === 'object' ? d.episode : null
  const ep = e && e.label != null ? { season: e.season ?? null, episode: e.episode ?? null, label: String(e.label) } : null
  const resume = typeof d.resume === 'boolean' ? d.resume : /^resume\b/i.test(String(d.label ?? ''))
  const genres = Array.isArray(d.genres) ? d.genres.map(String) : []
  return { series: { overview: d.overview ?? null, rating: d.rating ?? null, score: Number.isFinite(d.score) ? d.score : null, year: d.year ?? null, genres }, resume, ep }
}

/* ---------- telling YouTube who is asking ----------
   Since 2025 YouTube refuses an embedded player that cannot say which site it is on: no Referer, and the player shows
   error 153 ("video player configuration error") instead of the trailer. The page's own Referrer-Policy (index.html and
   the server's header) makes sure the browser sends the site's origin; these say the same thing inside the player's own
   parameters, as YouTube's player API asks, so a WebView or proxy that drops the header still names the site. */
const ytIdentity = () => ({ origin: location.origin, widget_referrer: location.origin + '/' })
/**
 * The TV app's trailer: an ordinary <video> on Flix's own copy of the trailer's MP4 (/api/trailer/:id/video, see
 * src/ytdirect.ts), dressed in the few calls of YouTube's player API that the trailer code uses, so everything else --
 * the sound swelling in, the loop before the end, the reveal once it has really played -- is the same code for both.
 * YouTube's embedded player never once showed a moving picture inside the television's WebView, while episodes, which are
 * plain video from Flix, always have. `host` is the placeholder it takes the place of.
 */
function videoTrailer(host, src, { onReady, onStateChange, onError } = {}) {
  const v = document.createElement('video')
  v.className = 'pv-vid'
  v.muted = true; v.defaultMuted = true; v.playsInline = true; v.autoplay = true; v.preload = 'auto'
  v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.setAttribute('tabindex', '-1'); v.setAttribute('aria-hidden', 'true')
  v.disablePictureInPicture = true
  // Nothing of a player on it, ever: Android's WebView draws its own big grey play mark over a <video> that has no picture
  // yet (no poster), and that showed in the poster's frame until the trailer started. A see-through poster takes its place,
  // and the browser's own buttons (download, full screen, remote playback) are switched off.
  v.poster = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  v.setAttribute('controlslist', 'nodownload nofullscreen noremoteplayback'); v.disableRemotePlayback = true
  let state = -1, dead = false
  const api = {
    getPlayerState: () => state,
    getCurrentTime: () => v.currentTime,
    getDuration: () => (Number.isFinite(v.duration) ? v.duration : 0),
    getVideoLoadedFraction: () => { try { return v.duration ? v.buffered.end(v.buffered.length - 1) / v.duration : 0 } catch { return 0 } },
    getPlaybackQuality: () => (v.videoHeight ? `${v.videoHeight}p` : null),
    seekTo: (t) => { try { v.currentTime = t } catch { /* not ready */ } },
    playVideo: () => { v.play()?.catch?.(() => {}) },
    pauseVideo: () => v.pause(),
    mute: () => { v.muted = true }, unMute: () => { v.muted = false }, isMuted: () => v.muted,
    setVolume: (x) => { v.volume = Math.max(0, Math.min(1, Number(x) / 100 || 0)) }, getVolume: () => Math.round(v.volume * 100),
    loadVideoById: () => {},
    getIframe: () => v,
    destroy: () => { dead = true; try { v.pause(); v.removeAttribute('src'); v.load() } catch { /* gone */ } v.remove() },
  }
  const set = (x) => { if (dead || state === x) return; state = x; onStateChange?.({ data: x, target: api }) }
  v.addEventListener('playing', () => set(1))
  v.addEventListener('waiting', () => { if (state === 1) set(3) })
  v.addEventListener('pause', () => { if (!v.ended) set(2) })
  v.addEventListener('ended', () => set(0))
  v.addEventListener('error', () => { if (!dead) onError?.({ data: `video:${v.error?.code ?? '?'}`, target: api }) })
  v.src = src
  host.replaceWith(v)
  queueMicrotask(() => { if (!dead) onReady?.({ target: api }) })
  return api
}
/** Inside the Flix app on a television (its WebView, which hands the page the FlixNative bridge). There every one of the
 *  show's trailers is tried as Flix's own copy first; YouTube's player is the last resort, after all of them. (It was taken
 *  away there altogether in 0.3.178, on the belief that it never plays in the WebView -- it does, and with it gone, a box
 *  that could not get its own copies said "No trailer for this show" for every show.) Nothing of YouTube's player is shown
 *  until its picture is moving (ytSettled), so a refusal leaves the poster or the still, not its pause mark. */
const tvApp = () => isTv && !!window.FlixNative

/**
 * Calls `done` once the player has really been playing for most of a second. Even with controls=0, YouTube draws its big
 * play/pause mark over the first moments of a muted autoplay (and its spinner while that first frame buffers), so a picture
 * revealed the instant it reports "playing" flashes that mark. Waiting until the clock has moved on is what keeps the home
 * screen's trailers free of any of YouTube's controls. Where the player has no clock to ask, wall time stands in for it.
 * Returns the function that stops waiting.
 */
function ytSettled(player, lastState, done, needS = 0.8) {
  let t0 = null, w0 = null
  const iv = setInterval(() => {
    let s = lastState(), c = null
    try { const ps = player?.getPlayerState?.(); if (typeof ps === 'number') s = ps; const ct = player?.getCurrentTime?.(); if (typeof ct === 'number') c = ct } catch { return }
    if (s !== 1) { t0 = w0 = null; return }
    if (c != null) { if (t0 == null) t0 = c; else if (c - t0 >= needS) { clearInterval(iv); done() } return }
    if (w0 == null) w0 = Date.now(); else if (Date.now() - w0 >= needS * 1000) { clearInterval(iv); done() }
  }, 100)
  return () => clearInterval(iv)
}
/* ---------- a trailer's sound ----------
 * Trailers play with their sound, but it never arrives all at once. Every trailer starts muted, because that is the only
 * way any browser lets a video start on its own, and the volume then swells in from silence under the picture once the
 * picture is showing (TRAILER_SOUND_IN_MS), easing up gently at first; leaving, it eases down while the picture fades
 * (TRAILER_SOUND_OUT_MS). A browser that will not let this page make sound yet (nothing on it has been touched or
 * clicked) pauses the video the moment it is unmuted: then it is muted again and carries on silently, never stopped.
 * The TV app lets a page play sound without a press. */
// 70%, the billboard's and a row's alike: at full volume a trailer starting under a quiet home screen was jarring. (The
// TV's trailers are also levelled to one loudness when the box keeps them: see keepTrailer in ytdirect.ts.)
const TRAILER_SOUND_IN_MS = 1800, TRAILER_SOUND_OUT_MS = 420, TRAILER_VOLUME = 70
/** Ease a YouTube player's volume from where it is to `to` (0-100) over `ms`. Rising, it starts slowly (the ear hears the
    first steps most); falling, it slows into silence and mutes. Returns a function that stops it where it is. */
function ytVolume(player, to, ms, done) {
  let from = 0
  try { from = player.isMuted() ? 0 : Number(player.getVolume()) || 0 } catch { /* not ready */ }
  if (to > 0) try { player.setVolume(Math.round(from)); player.unMute() } catch { /* not ready */ }
  const t0 = performance.now()
  const iv = setInterval(() => {
    const k = Math.min(1, (performance.now() - t0) / ms)
    const e = to > from ? k * k * (3 - 2 * k) * k : 1 - (1 - k) * (1 - k)
    try { player.setVolume(Math.round(from + (to - from) * e)) } catch { /* gone */ }
    if (k >= 1) { clearInterval(iv); if (to <= 0) try { player.mute() } catch { /* gone */ } done?.() }
  }, 40)
  return () => clearInterval(iv)
}
/** The sound side of one trailer: up() swells it in, down() eases it out; refused() is asked of a pause that arrives just
    after up(), and answers true (having muted and restarted it) when that pause was the browser refusing the sound. */
function trailerSound(player) {
  let stop = null, upAt = 0, refusedOnce = false
  return {
    up() { stop?.(); if (refusedOnce) return; upAt = Date.now(); stop = ytVolume(player, TRAILER_VOLUME, TRAILER_SOUND_IN_MS) },
    down(ms = TRAILER_SOUND_OUT_MS, done) { stop?.(); upAt = 0; stop = ytVolume(player, 0, ms, done) },
    refused() {
      if (!upAt || Date.now() - upAt > 2500) return false
      stop?.(); stop = null; upAt = 0; refusedOnce = true
      try { player.mute(); player.playVideo() } catch { /* gone */ }
      return true
    },
    cancel() { stop?.(); stop = null },
  }
}
/** A row trailer coming on or going off (tilePreviews): the billboard's own trailer steps aside meanwhile, so two
    soundtracks never play over each other. */
const PREVIEW_EVENT = 'flix:preview'

/* ---------- the billboard's trailer ---------- */
/**
 * A trailer that never plays leaves nothing behind: this is the one line per attempt in the device's own log, through the same
 * client diag path the player already uses, under the area 'trailer'. It carries why YouTube refused (its own error code, or
 * null when the wait simply ran out), the player's state at that moment, which video, and which of the two trailers it was, so
 * the next "it does nothing on the television" can be read off the box instead of guessed at. Once per attempt, never per frame.
 */
function trailerDiag(where, videoId, code, state) {
  try { api('/api/diag/client', { kind: 'trailer', area: 'trailer', ctx: { where, video: String(videoId ?? '').slice(0, 24), code: code ?? null, state: state ?? null, tv: isTv } }).catch(() => {}) } catch { /* logging must never break the page */ }
}
/**
 * Every way a row trailer can stop before YouTube is even asked used to be silent, so a television that never once played
 * one left not a single 'trailer' line in twenty days of log. Each reason now says itself, once per page load (resting on
 * forty shows with the switch off is one line, not forty): 'off' (the Profile switch), 'offline', 'hidden', 'busy' (the
 * player or a PIN box is open), 'none' (the show has no trailer), 'ids' (asking Flix for it failed), 'script' (YouTube's
 * player script did not load), and 'playing' the first time one really does play.
 */
const previewNoted = new Set()
function previewNote(why, show, more = {}) {
  if (previewNoted.has(why)) return
  previewNoted.add(why)
  try { api('/api/diag/client', { kind: 'trailer', area: 'trailer', ctx: { where: 'preview', why, show: Number(show) || null, tv: isTv, ...more } }).catch(() => {}) } catch { /* logging must never break the page */ }
}
/**
 * A few seconds after the billboard has been on screen, the show's trailer fades in behind the title -- its sound swelling in, no controls,
 * just the picture moving -- and fades back to the still when it ends. It runs only where there is a screen to watch from
 * (a television or a big window), never in a hidden tab, and it pauses whenever the billboard
 * scrolls out of view. It talks to YouTube (the privacy-friendly nocookie host), so it can be turned off per device on the
 * Profile page. Returns the function that tears it down, or null when it must not run.
 */
/** The Profile page's "Play trailer previews" switch: on unless this device turned it off, the television included. */
const previewsOn = () => store.get('previews', true)
function heroTrailer(hero, seriesId) {
  if (!hero || !bigScreen() || !previewsOn() || !navigator.onLine) return null
  let dead = false, player = null, box = null, io = null, visible = true, shown = false, settling = null, watch = null, timer = setTimeout(start, 5000), cur = null, last = null, said = false
  let sound = null, aside = false
  /** Whether it should be playing now: on screen, the tab in front, and no row trailer playing. */
  const wanted = () => visible && !aside && !document.hidden
  /** Play with its sound swelling in, or ease the sound out and then pause, as `wanted` says. */
  const follow = () => {
    if (!player) return
    // Paused, the billboard goes back to its still rather than show a frozen frame (or YouTube's pause mark over one).
    if (wanted()) { try { player.playVideo?.() } catch { /* not ready */ } if (shown) { fade(true); sound?.up() } }
    else if (shown && sound) { fade(false); sound.down(TRAILER_SOUND_OUT_MS, () => { if (!wanted()) try { player?.pauseVideo?.() } catch { /* gone */ } }) }
    else try { player.pauseVideo?.() } catch { /* not ready */ }
  }
  const onPreview = (e) => {
    aside = !!e.detail?.on
    // A television decodes only one or two videos at a time, and a paused billboard keeps its decoder: the row's trailer then
    // reported "playing" and never showed a picture. On a television the billboard's player is put away entirely while a
    // show is held or its trailer plays, and started afresh a moment after it has gone.
    if (isTv) { clearTimeout(timer); timer = null; if (aside) gone(); else if (!dead && !player) timer = setTimeout(start, 2500); return }
    follow()
  }
  document.addEventListener(PREVIEW_EVENT, onPreview)
  /** The player's own answer to "what were you doing", with the last state it reported as the fallback: a player that never
      got as far as reporting one has no getPlayerState to ask. */
  const pstate = () => { try { const s = player?.getPlayerState?.(); return typeof s === 'number' ? s : last } catch { return last } }
  const say = (code) => { if (said) return; said = true; trailerDiag('billboard', cur, code, pstate()) }
  const fade = (on) => { box?.classList.toggle('on', on); hero.classList.toggle('tr-on', !!(on && box)) }
  async function start() {
    // A billboard that is no longer on the page (a redraw that did not put this one away) stops here, for good.
    if (!dead && !hero.isConnected) return stop()
    if (dead || document.hidden) return
    let ids
    try { ids = (await api(`/api/trailer/${seriesId}`)).ids } catch { return }
    if (dead || !ids?.length) return
    if (!isTv) try { await ytApi() } catch { return }
    if (!dead && !hero.isConnected) return stop()
    if (dead || player || (isTv && aside)) return
    box = document.createElement('div'); box.className = 'hero-tr'; box.setAttribute('aria-hidden', 'true')
    box.innerHTML = '<div id="htp"></div>'
    // Under the backdrop, at full opacity: the backdrop is what fades away when the trailer is moving (style.css), because a
    // WebView can give a video that starts inside an invisible frame no picture at all (see the row trailers' veil).
    const bd = $('.bd', hero)
    if (bd) bd.before(box); else hero.prepend(box)
    let n = 0
    cur = ids[0]
    const next = () => { if (++n < ids.length) { cur = ids[n]; said = false; player.loadVideoById({ videoId: ids[n] }) } else gone() }
    // On the television, Flix's own copy of the trailer (videoTrailer) only; elsewhere YouTube's player.
    let viaDirect = false
    const toYouTube = async () => {
      if (!viaDirect || dead) return
      sound?.cancel(); sound = null
      try { player?.destroy?.() } catch { /* gone */ }
      player = null
      if (!box?.isConnected) return
      const ph = document.createElement('div'); ph.id = 'htp'; box.prepend(ph)
      // In the TV app the show's next trailer is tried as Flix's own copy first; with none left, YouTube's player, from the first.
      if (tvApp() && ++n < ids.length) { cur = ids[n]; player = videoTrailer(ph, `/api/trailer/${seriesId}/video?v=${encodeURIComponent(cur)}`, events); armWatch(DIRECT_WAIT_MS); return }
      if (tvApp()) { n = 0; cur = ids[0] }
      viaDirect = false
      try { await ytApi() } catch { return gone() }
      if (!dead && box?.isConnected) { youTube(); armWatch(15000) }
    }
    const youTube = () => { player = new YT.Player('htp', { videoId: cur, host: 'https://www.youtube-nocookie.com',
      playerVars: { ...ytIdentity(), autoplay: 1, mute: 1, controls: 0, disablekb: 1, fs: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3, cc_load_policy: 0 },
      events }) }
    const events = {
        // The iframe is never somewhere the remote can land: keys sent into it would stop reaching Flix's own navigation.
        onReady: (e) => { e.target.mute(); sound = trailerSound(e.target); try { e.target.getIframe?.()?.setAttribute('tabindex', '-1') } catch { /* fine */ } if (wanted()) e.target.playVideo() },
        // Only a picture that is really moving is shown; the still stays up through buffering and any error.
        // It is shown only once it has played for a moment, so YouTube's play/pause mark is never seen (see ytSettled).
        onStateChange: (e) => {
          last = e.data
          if (e.data === 2 && sound?.refused()) return // the browser would not have sound yet: carry on silently
          if (e.data === 1) { if (shown) fade(true); else settling ??= ytSettled(player, () => last, () => { settling = null; clearTimeout(watch); watch = null; if (dead) return; shown = true; trailerStarted(); fade(true); if (wanted()) sound?.up() }) }
          else if (e.data === 0) { fade(false); setTimeout(() => !dead && gone(), 1200) }
        },
        onError: (e) => { if (viaDirect) return toYouTube(); say(e?.data); next() },
      }
    if (isTv) { viaDirect = true; player = videoTrailer($('#htp', box), `/api/trailer/${seriesId}/video?v=${encodeURIComponent(cur)}`, events) }
    else youTube()
    // Off screen, its sound eases out and it stops: nothing plays under the rows, and it picks up (sound swelling back in)
    // when the billboard is back.
    io?.disconnect(); document.removeEventListener('visibilitychange', onVis) // started again after a row's trailer (a television)
    io = new IntersectionObserver(([en]) => {
      const now = en.isIntersecting && en.intersectionRatio > 0.35
      if (now === visible) return
      visible = now; follow()
    }, { threshold: [0, 0.35, 0.6] })
    io.observe(hero)
    document.addEventListener('visibilitychange', onVis)
    // A player that has shown no picture is not going to: put it away rather than leave an invisible one running under the
    // billboard. The box's own copy gets as long as a row trailer's does (DIRECT_WAIT_MS): the first time a trailer is asked
    // for, the box has to find (sometimes download) it, which took longer than the 15 s this was, so the billboard gave up
    // on every trailer the box had not fetched before.
    armWatch(viaDirect ? DIRECT_WAIT_MS : 15000)
  }
  const armWatch = (ms) => { clearTimeout(watch); watch = setTimeout(() => { if (!shown) { say(null); gone() } }, ms) }
  const onVis = () => { if (document.hidden) { sound?.cancel(); try { player?.mute?.(); player?.pauseVideo?.() } catch { /* not ready */ } } else follow() }
  function gone() { sound?.cancel(); sound = null; settling?.(); settling = null; clearTimeout(watch); watch = null; hero.classList.remove('tr-on'); if (shown) { shown = false; trailerStopped() } try { player?.destroy?.() } catch { /* already gone */ } player = null; box?.remove(); box = null }
  function stop() { dead = true; clearTimeout(timer); io?.disconnect(); document.removeEventListener('visibilitychange', onVis); document.removeEventListener(PREVIEW_EVENT, onPreview); gone() }
  return stop
}


/* ---------- press and hold a show ---------- */
/**
 * On the home page, press and hold a show -- a finger on a phone, the remote's OK button on the TV, the mouse button on a
 * computer -- and its trailer plays well under two seconds after the press began. While it is held the poster sinks in a little
 * and a light gathers round its edge, and the trailer is already loading, unseen, under the poster; when the hold completes
 * it pops: on the TV and a computer the card springs open to 16:9 where it stands in its row (the tiles
 * beside it move aside), and on a phone the trailer leaps out of the poster into a card centred on the screen. Let go sooner
 * and it is an ordinary press: the show opens -- but only a quick press. Once a press has clearly become a hold
 * (PREVIEW_INTENT_MS), letting go early no longer opens the show: the hold carries on by itself and the trailer plays.
 * Once open, the trailer just plays -- no controls, nothing of YouTube's, looping rather than ending -- until it is pressed
 * again (which opens the show's page) or you go somewhere else (another show, a scroll, Back), when it snaps shut to its poster.
 * One player at a time, made only once a hold has completed. Trailers come from YouTube (the privacy-friendly nocookie host),
 * so it is the Profile page's "Play trailer previews" switch that turns them off; never in a hidden tab.
 */
/** How long a show is held before its card springs open. With the open (PREVIEW_GROW_MS) the trailer is on screen about a
    second after the press began (a 1 s hold and a .7 s open read as two seconds). */
const PREVIEW_HOLD_MS = 500
/** A quiet beat at the start of a press before anything shows (no sink, no tracer): a finger that is really starting a
    swipe has moved, or the row has scrolled, by then, so a swipe never lights a poster. The whole hold is this plus
    PREVIEW_HOLD_MS. */
const PREVIEW_WAIT_MS = 250
/** A press held this long is a hold, not a tap: let go after it (and before PREVIEW_HOLD_MS) and the trailer still plays,
    rather than the show opening because the button came up a moment too soon. A tap is far quicker than this. */
const PREVIEW_INTENT_MS = 350
/** How far into a press it is clearly a hold and not a tap: the trailer starts loading under the poster then, so that it is
    already moving when the hold completes and the card opens in one movement instead of popping, waiting, then growing. */
const PREVIEW_PREP_MS = 200
/** A highlighted show that has been rested on this long says how to play its trailer (a pill under the poster). */
const PREVIEW_HINT_MS = 3000
/** A player that has shown no moving picture by now is not going to: the card puts its light out and stays a poster. */
const PREVIEW_GIVE_UP_MS = 10000
/** How long the TV waits for the box's own copy of a trailer before trying the next. The first time a trailer is asked for,
    the box has yt-dlp work out (and sometimes download whole) where YouTube keeps it, which on a small box takes longer
    than the 15 s this used to be: the TV gave up on it, started the next one alongside, and played neither. */
const DIRECT_WAIT_MS = 35000
/** After three refusals in a row the box's copies are left alone for this long, then asked for again. */
const DIRECT_RETRY_MS = 5 * 60_000
/** How long the card takes to open out to 16:9 in its row (the picture is shown once it has), and to close back. */
const PREVIEW_GROW_MS = 460
const PREVIEW_SHUT_MS = 440
// Closing eases out like opening does (quick to answer, long gentle settle), so the card and the row glide back together
// rather than gathering and snapping shut.
const PV_OPEN_EASE = 'cubic-bezier(.22,.8,.24,1)', PV_SHUT_EASE = 'cubic-bezier(.3,.7,.2,1)'
/** The trailer goes back to its start this close to its end, before YouTube can draw its replay mark or end screen over it. */
const PREVIEW_END_TRIM_S = 1.2
/** Puts away a trailer a hold opened, if there is one (Android's Back, see pageBack); true when it did. Set by tilePreviews. */
let previewBack = () => false
/** Where a hold plays a trailer: the home page (and its search results), nowhere else. */
const onHome = () => !location.hash || /^#\/?(\?|$)/.test(location.hash)
/**
 * The grown card is wider than the poster it was, so at the right-hand end of a row its far edge is past what the row shows.
 * The row is brought round to it at once, inside the same change as the width (flipRow), so the slide that follows carries
 * the row round too, instead of the row jumping once the card has finished opening.
 */
function bringIn(card) {
  const row = card.closest?.('.row-scroll')
  if (!row) return
  const r = row.getBoundingClientRect(), b = card.getBoundingClientRect(), pad = 48 // clear of the row's right-hand arrow
  const dx = b.right > r.right - pad ? b.right - r.right + pad : b.left < r.left + pad ? b.left - r.left - pad : 0
  if (dx) row.scrollTo({ left: row.scrollLeft + dx, behavior: 'instant' })
}
/**
 * A card opening out (or closing back) in its row, smoothly on a television. Its width used to be animated, which lays the
 * whole row out again on every frame -- more than a TV's WebView can do while a trailer is loading, so it stuttered (and on
 * the TV a focus rule's own `transition` replaced the width's, so the card jumped to its new size in one frame and the row
 * jumped after it). Instead every card in the row is measured where it is on screen, `change` is made in one go (one
 * layout), each is measured again, and those that moved are slid from where they were to where they now are by a
 * transform, which the compositor runs by itself whatever the page is busy with. A slide still running is taken over
 * from where it has got to.
 */
function flipRow(box, change, ms, easing) {
  const kids = box.parentElement ? [...box.parentElement.children] : [box]
  const before = kids.map((k) => k.getBoundingClientRect())
  for (const k of kids) { k._pvFlip?.cancel(); k._pvFlip = null }
  change()
  if (!ms || rmq.matches) return
  const far = innerWidth * 2
  kids.forEach((k, i) => {
    const a = before[i], b = k.getBoundingClientRect(), dx = a.left - b.left, dy = a.top - b.top
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return
    if ((a.right < -far || a.left > far) && (b.right < -far || b.left > far)) return // nowhere near the screen either way
    try { k._pvFlip = k.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0px, 0px)' }], { duration: ms, easing }) } catch { /* no animations here */ }
  })
}
/**
 * How much of the trailer's stage is open, as a window sliding over it: `hide` px of its right-hand end are out of sight.
 * The stage (which clips) is slid left by that much and its pane, holding the picture, slid back right by exactly as much,
 * so the picture stands still and only the stage's right-hand edge, rounded corners and all, moves. Both are transforms.
 */
const pvHidden = (stage) => { try { return -(new DOMMatrix(getComputedStyle(stage).transform).m41 || 0) } catch { return 0 } }
function pvWindow(stage, from, to, ms, easing) {
  const pane = stage?.querySelector?.('.pv-pane')
  if (!pane) return
  stage._pvWin?.forEach((a) => a.cancel())
  stage._pvWin = null
  if (rmq.matches || !ms) { if (to > 0) stage.style.visibility = 'hidden'; return }
  const o = { duration: ms, easing, fill: 'forwards' }
  try {
    stage._pvWin = [stage.animate([{ transform: `translateX(${-from}px)` }, { transform: `translateX(${-to}px)` }], o),
      pane.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], o)]
  } catch { if (to > 0) stage.style.visibility = 'hidden' }
}
/** Calls `fn` once animation `a` has finished (not if it was cancelled: whatever cancelled it has taken over), or after `ms`. */
const pvAfter = (a, ms, fn) => { if (a?.finished) a.finished.then(fn, () => {}); else setTimeout(fn, ms) }
/** An opacity fade that starts from wherever the element is now (a fade still running is taken over). */
function pvFade(el, to, ms, easing, delay = 0) {
  if (!el) return
  const from = parseFloat(getComputedStyle(el).opacity)
  el._pvFade?.cancel(); el._pvFade = null
  if (rmq.matches || !ms) { el.style.opacity = String(to); return }
  el.style.opacity = String(to)
  try { el._pvFade = el.animate([{ opacity: Number.isFinite(from) ? from : 1 - to }, { opacity: to }], { duration: ms, delay, easing, fill: 'backwards' }) } catch { /* shown as it ends */ }
}
/** On a phone the trailer does not grow inside its row: a 357 px card in a grid of 134 px posters wrapped onto a line of its
    own (or past the screen's edge), so it lifts out instead and plays in a card centred on the screen. */
const pvFloatMq = matchMedia('(max-width: 640px)')
/** Trailer ids per show, asked for once a page load: the lead-up asks ahead, so the player can be made the moment it ends. */
const trailerIds = new Map()
const trailerIdsOf = (id) => {
  // null: the box is still looking this show's trailer up (it has not been asked before) -- not kept, so the next ask is a fresh one.
  if (!trailerIds.has(id)) trailerIds.set(id, api(`/api/trailer/${id}`).then((r) => { if (r?.pending) { trailerIds.delete(id); return null } return r?.ids ?? [] }).catch((e) => { trailerIds.delete(id); throw e }))
  return trailerIds.get(id)
}
function tilePreviews() {
  let timer = null, pre = null, lead = null, tile = null, stage = null, player = null, seq = 0, giveUp = null, playing = false, settling = null, glow = null, showT = null, endWatch = null, sound = null
  /** Whether the billboard has been asked to step aside (PREVIEW_EVENT): from the moment a hold begins until it is put away,
      so on a television its player has let go of the video decoder before this one is made. */
  let asideAsked = false
  const stepAside = (on) => { if (asideAsked === on) return; asideAsked = on; document.dispatchEvent(new CustomEvent(PREVIEW_EVENT, { detail: { on } })) }
  /** The show whose hold has completed: its trailer is opening or playing, and pressing it again opens its page. */
  let opened = null
  /** Set by prepare once its player exists: called when the hold completes, to open the card (see prepare). */
  let arm = null
  const noTrailer = new Set()
  /** Where the page was when the hold began: the trailer is put away if the page really scrolls away from it. */
  let scrollAt = 0
  // The box could not hand over its own copy of a trailer: a <video> reports every refusal (one video YouTube will not give,
  // as much as no yt-dlp at all) as the same error 4, so one is not taken to mean all. Three in a row are; any trailer that
  // plays clears the count.
  // Only for a while, though: the TV app stays open for days, and three refusals used to switch the box's copies off for the
  // rest of that -- every trailer after went to YouTube's player, which does not play in the TV's WebView, so no trailer
  // played on the TV again until the app was restarted. After five minutes the box is asked again.
  let directFails = 0, directOffAt = 0
  const directRefusedNow = () => {
    if (directFails < 3) return false
    if (Date.now() - directOffAt > DIRECT_RETRY_MS) { directFails = 0; return false }
    return true
  }
  /** Shows the box has been asked to get a trailer ready for (the TV only; see /api/trailer/:id/prep). */
  const prepped = new Set()
  /** How long the picture takes to go before the card snaps back: a beat, so the video is never seen squeezed. */
  // A beat for the picture to settle back to the trailer's still before the card closes over it.
  const PREVIEW_OUT_MS = 90
  const idOf = (t) => Number(t.dataset.s) || Number(/series\/(\d+)/.exec(t.getAttribute('href') || '')?.[1]) || 0
  /* The poster's own movement, on its `scale` (which adds to the transform a hover or the TV's highlight already gives it):
     it sinks in while held, pops when the hold completes, and lands with a little click when the trailer snaps shut. */
  const anim = (el, frames, opts) => { if (!el?.animate || rmq.matches) return null; try { return el.animate(frames, opts) } catch { return null } }
  const sink = (t) => { const p = $('.poster', t); t._pvSink?.cancel(); t._pvSink = anim(p, [{ scale: 1 }, { scale: 0.93 }], { duration: PREVIEW_HOLD_MS, easing: 'cubic-bezier(.25,.1,.25,1)', fill: 'forwards' }) }
  const unsink = (t) => {
    const a = t._pvSink, p = $('.poster', t); if (!a || !p) return
    t._pvSink = null
    const at = parseFloat(getComputedStyle(p).scale) || 1
    a.cancel(); anim(p, [{ scale: at }, { scale: 1 }], { duration: 260, easing: 'cubic-bezier(.2,.9,.3,1.25)' })
  }
  const pop = (t) => { t._pvSink?.cancel(); t._pvSink = null; t._pvPop = anim($('.poster', t), [{ scale: 0.93 }, { scale: 1.08, offset: 0.38 }, { scale: 0.985, offset: 0.72 }, { scale: 1 }], { duration: 620, easing: 'cubic-bezier(.2,.7,.3,1)' }) }
  const land = (t) => anim($('.poster', t), [{ scale: 1 }, { scale: 0.95, offset: 0.4 }, { scale: 1.015, offset: 0.75 }, { scale: 1 }], { duration: 420, easing: 'ease-out' })
  /** Back to the poster: the poster comes back over the picture, the sound eases out, and the card snaps shut; the player is
      torn down once it is unseen and silent. */
  const close = () => {
    clearTimeout(timer); timer = null
    clearTimeout(pre); pre = null
    clearTimeout(lead); lead = null
    clearTimeout(giveUp); giveUp = null
    clearTimeout(showT); showT = null
    clearInterval(endWatch); endWatch = null
    seq++
    settling?.(); settling = null
    dimGlow()
    hideLoading()
    opened = null; arm = null
    // The old player and its stage are let go of here (and lose the id the next one is made with), and are torn down once
    // they are invisible.
    const oldPlayer = player, oldStage = stage, oldSound = sound, wasLive = playing
    player = null; stage = null; sound = null
    if (oldStage) {
      oldStage.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'))
      oldStage.classList.add('pv-gone')
      if (wasLive) oldSound?.down(TRAILER_SOUND_OUT_MS); else oldSound?.cancel()
      oldStage._wrap?.classList.add('pv-gone')
      let gone = false
      const tearDown = () => { if (gone) return; gone = true; oldSound?.cancel(); try { oldPlayer?.destroy?.() } catch { /* already gone */ } (oldStage._wrap ?? oldStage).remove() }
      // A card closing back in its row keeps its stage until it has closed over it: shrink lets go of it when its slide has
      // really finished (a timer can run out before an animation the page was too busy to start), this is only the backstop.
      if (tile?.classList.contains('pv-grow') && !oldStage._wrap) { oldStage._pvTearDown = tearDown; setTimeout(tearDown, 2500) }
      else setTimeout(tearDown, TRAILER_SOUND_OUT_MS + 80)
    } else try { oldPlayer?.destroy?.() } catch { /* already gone */ }
    if (playing) { playing = false; trailerStopped() }
    stepAside(false)
    const t = tile
    tile = null
    if (!t) return
    unsink(t)
    clearTimeout(t._pvShrink)
    if (t.classList.contains('pv-grow')) t._pvShrink = setTimeout(() => shrink(t, oldStage), wasLive ? PREVIEW_OUT_MS : 0)
    else if (oldStage?._wrap) setTimeout(() => land(t), 200) // the lifted card snaps back into its poster, and it lands
  }
  /** The Queue sizes its own card, not the tile inside it, so that is the box that changes width. */
  const boxOf = (t) => (t.parentElement?.classList.contains('qcard') ? t.parentElement : t)
  /**
   * A copy of the poster as it was (its picture, and what is printed on it), lying over the left-hand end of the opened card:
   * it fades away as the card opens and back as it closes, so the poster turns into the trailer's still rather than being
   * swapped for it. It wears the poster's own shadow and ring.
   */
  const ghostOf = (t, poster, w, h, fresh = 1) => {
    let g = t._pvGhost
    if (!g) {
      // A new ghost starts where its fade starts from: seen fully when opening (it fades away), unseen when closing (it
      // fades in). It used to start fully seen either way, so closing cut straight to the poster instead of dissolving.
      g = document.createElement('span'); g.className = 'pv-ghost'; g.setAttribute('aria-hidden', 'true'); g.style.opacity = String(fresh)
      const img = $('img', poster), src = img && img.classList.contains('in') ? img.currentSrc || img.src : ''
      const bg = getComputedStyle(poster).backgroundImage
      g.style.backgroundImage = [src ? `url("${String(src).replace(/"/g, '%22')}")` : '', bg && bg !== 'none' ? bg : ''].filter(Boolean).join(', ')
      for (const c of poster.children) if (!c.matches('img, .pv-stage, .pv-glow, .pv-hint, .pv-ring, .pv-ghost')) g.append(c.cloneNode(true))
      t._pvGhost = g
    }
    g.style.width = w + 'px'; g.style.height = h + 'px'; g.style.boxShadow = t._pvShadow || ''
    poster.append(g)
    return g
  }
  /** The ring (and shadow) the poster wore, drawn round the whole opened card. */
  const ringOf = (t, poster) => {
    let r = $('.pv-ring', poster)
    if (!r) { r = document.createElement('span'); r.className = 'pv-ring'; r.setAttribute('aria-hidden', 'true'); poster.prepend(r) }
    r.style.boxShadow = t._pvShadow || ''
    return r
  }
  /** The stage opened out to the card's full width (`w` px), its picture laid out once at the size it will be seen at. */
  const widen = (st, w) => {
    if (!st) return
    st.style.right = 'auto'; st.style.width = w + 'px'
    // Opened out, the box is 16:9: the trailer's own still fills it (the poster under it, if the show has no still), where the
    // poster's picture would have been blown up and cropped to a strip. The poster's ghost covers the change.
    const veil = $('.pv-veil', st)
    if (veil && st._still && !veil._wide) { veil._wide = true; veil.style.backgroundImage = [st._still, veil.style.backgroundImage].filter(Boolean).join(', ') }
  }
  /**
   * The card opens out to 16:9 where it stands; the tiles beside it slide aside and the row keeps its height. The width
   * changes once (flipRow); the stage's right-hand edge slides out to the new width (pvWindow) while the poster's ghost
   * fades away over it, and the ring crosses over from the poster to the whole card. Transforms and opacity only.
   */
  const grow = (t) => {
    const poster = $('.poster', t)
    clearTimeout(t._pvShrink); t._pvStep = null
    if (!poster) return
    const st = stage && poster.contains(stage) ? stage : null
    // Opened again before it had begun to come back: it simply stays open, round the new stage.
    if (t.classList.contains('pv-grow')) { widen(st, poster.offsetWidth); return }
    const box = boxOf(t), closing = t.classList.contains('pv-shut')
    const w0 = poster.offsetWidth, h0 = poster.offsetHeight
    const cs = getComputedStyle(poster)
    if (!closing) t._pvShadow = cs.boxShadow !== 'none' ? cs.boxShadow : ''
    const scale = parseFloat(cs.scale) || 1
    const ghost = ghostOf(t, poster, w0, h0)
    // The light of the hold goes with the poster: it flashes once and fades with the ghost, never stretched round the card.
    if (glow && glow.parentNode === poster) { ghost.append(glow); popGlow() }
    t._pvSink?.cancel(); t._pvSink = null; t._pvPop?.cancel(); t._pvPop = null
    flipRow(box, () => {
      if (!t.classList.contains('wide')) { clearTimeout(t._pvHold); t.style.setProperty('--pv-h', h0 + 'px'); t.classList.add('pv-hold') }
      // The highlight's scale and the hold's sink let go about the poster's own centre, not the wide card's.
      poster.style.transformOrigin = `${w0 / 2}px 50%`
      t.classList.remove('pv-shut')
      t.classList.add('pv-grow')
      if (box !== t) box.classList.add('pv-grow')
      t.closest('.row-scroll')?.classList.add('pv-row')
      bringIn(box)
    }, PREVIEW_GROW_MS, PV_OPEN_EASE)
    const w = poster.offsetWidth
    widen(st, w)
    pvWindow(st, Math.max(0, w - w0), 0, PREVIEW_GROW_MS, PV_OPEN_EASE)
    if (scale !== 1) anim(poster, [{ scale }, { scale: 1 }], { duration: PREVIEW_GROW_MS, easing: PV_OPEN_EASE })
    pvFade(ghost, 0, PREVIEW_GROW_MS * 0.7, 'cubic-bezier(.4,0,.6,1)', PREVIEW_GROW_MS * 0.1)
    pvFade(ringOf(t, poster), 1, PREVIEW_GROW_MS * 0.5, 'ease-out', PREVIEW_GROW_MS * 0.5)
    const mine = t._pvStep = {}
    pvAfter(st?._pvWin?.[0], PREVIEW_GROW_MS + 40, () => {
      if (t._pvStep !== mine || !t.classList.contains('pv-grow')) return
      poster.style.removeProperty('transform-origin')
      ghost.remove(); t._pvGhost = null
    })
  }
  /** Closing back: the width changes back at once, and the stage's edge slides back in over the tiles sliding back, while
      the poster's ghost fades in over it. The stage is let go of by close() once this is done. */
  const shrink = (t, st) => {
    const poster = $('.poster', t)
    if (!poster || !t.classList.contains('pv-grow')) return
    const box = boxOf(t), w = poster.offsetWidth
    const hidden = st?.isConnected ? pvHidden(st) : 0
    t.classList.add('pv-shut')
    flipRow(box, () => {
      t.classList.remove('pv-grow', 'pv-live')
      if (box !== t) box.classList.remove('pv-grow')
      t.closest('.row-scroll')?.classList.remove('pv-row')
    }, PREVIEW_SHUT_MS, PV_SHUT_EASE)
    const w0 = poster.offsetWidth, h0 = poster.offsetHeight
    if (st?.isConnected) pvWindow(st, hidden, Math.max(0, w - w0), PREVIEW_SHUT_MS, PV_SHUT_EASE)
    const ghost = ghostOf(t, poster, w0, h0, 0)
    // The poster dissolves back in over the first two thirds of the close, so it is whole by the time the row settles; the
    // ring round the wide card hands over to the poster's own as it does.
    pvFade(ghost, 1, PREVIEW_SHUT_MS * 0.65, 'cubic-bezier(.33,0,.2,1)', PREVIEW_SHUT_MS * 0.05)
    const ring = $('.pv-ring', poster)
    pvFade(ring, 0, PREVIEW_SHUT_MS * 0.5, 'ease-out')
    const mine = t._pvStep = {}
    pvAfter(st?._pvWin?.[0] ?? ghost._pvFade, PREVIEW_SHUT_MS + 30, () => {
      if (st) { st.style.visibility = 'hidden'; st._pvTearDown?.() }
      if (t._pvStep !== mine || t.classList.contains('pv-grow')) return // opened again meanwhile
      t.classList.remove('pv-shut', 'pv-hold'); t.style.removeProperty('--pv-h')
      poster.style.removeProperty('transform-origin')
      ghost.remove(); t._pvGhost = null; ring?.remove()
    })
  }
  /**
   * The lead-up: while a show is held, a light gathers round the edge of its poster over the hold while a bright tracer circles it, quickening, then breathes at
   * full until the trailer is really moving, when it bursts outward and is gone as the picture takes its place.
   */
  const lightGlow = (t, ms) => {
    const poster = $('.poster', t)
    if (!poster) return
    glow = document.createElement('span'); glow.className = 'pv-glow'; glow.setAttribute('aria-hidden', 'true')
    glow.style.setProperty('--pv-rest', ms + 'ms')
    glow.innerHTML = '<i></i><b></b>'
    poster.append(glow)
    // pv-charge / pv-charged mark the tile as held and as held for the full time (no longer drawn on a TV: the tracer,
    // cut with a clip-path there, is the light round the poster everywhere).
    glow._t = t; t.classList.remove('pv-charged'); t.classList.add('pv-charge')
    clearTimeout(t._pvCharged); t._pvCharged = setTimeout(() => { if (t.classList.contains('pv-charge')) t.classList.add('pv-charged') }, ms)
  }
  const unCharge = (g) => { const t = g._t; if (t) { clearTimeout(t._pvCharged); t.classList.remove('pv-charge', 'pv-charged') } }
  const dimGlow = () => { const g = glow; glow = null; if (!g) return; unCharge(g); g.classList.add('out'); setTimeout(() => g.remove(), 500) }
  const popGlow = () => { const g = glow; glow = null; if (!g) return; unCharge(g); g.classList.add('pop'); setTimeout(() => g.remove(), 900) }
  // Reduced motion is not a reason: the Profile switch is what turns trailers off, and with reduced motion the card simply
  // opens without the spring (and, except on a television, without the light: style.css). A television's own "remove
  // animations" setting reports reduced motion, and was enough to stop every trailer on it without a word.
  const blocked = () => !previewsOn() ? 'off' : !navigator.onLine ? 'offline' : document.hidden ? 'hidden' : $('.player') || document.querySelector('.pin-modal') ? 'busy' : null
  const allowed = (id) => { const why = blocked(); if (why) previewNote(why, id); return !why }
  /** Whether holding this show would play a trailer: it is on the home page and nothing stands in the way. */
  const holdable = (t) => { const id = idOf(t); return !!id && onHome() && !noTrailer.has(id) && allowed(id) }
  /**
   * Warmed while a show is only highlighted (or under the mouse), so a hold has nothing left to fetch but the video itself and
   * the trailer is on screen two seconds after the press: the show's trailer ids, YouTube's player script, and an open
   * connection to the player's host. Only with trailers switched on, on the home page -- nothing else contacts YouTube.
   */
  let warmed = false
  const warm = (t) => {
    const id = idOf(t)
    if (!id || noTrailer.has(id) || !onHome() || blocked()) return
    trailerIdsOf(id).catch(() => {})
    if (warmed) return
    warmed = true
    for (const h of ['https://www.youtube-nocookie.com', 'https://i.ytimg.com']) { const l = document.createElement('link'); l.rel = 'preconnect'; l.href = h; l.crossOrigin = ''; document.head.append(l) }
    ytApi().catch(() => { warmed = false })
  }
  // Not on every press: holding an arrow key through a rail used to ask the server for each poster it passed, in the middle
  // of the very frames that draw the highlight moving. Only a show the highlight stays on for a moment is warmed.
  let warmT = 0, prepT = 0
  document.addEventListener('focusin', (e) => {
    const t = e.target.closest?.('#app .tile'); clearTimeout(warmT); clearTimeout(prepT)
    if (!t) return
    warmT = setTimeout(() => { if (document.activeElement === t) warm(t) }, 350)
    // On the television, a show the highlight rests on has its trailer fetched ahead by the box, so a hold plays at once.
    if (isTv) prepT = setTimeout(() => {
      const id = idOf(t)
      if (document.activeElement !== t || !id || prepped.has(id) || directRefusedNow() || noTrailer.has(id) || !onHome() || blocked()) return
      prepped.add(id); api(`/api/trailer/${id}/prep`).catch(() => {})
    }, 600)
  })
  document.addEventListener('pointerover', (e) => { if (e.pointerType === 'mouse') { const t = e.target.closest?.('#app .tile'); if (t) warm(t) } }, { passive: true })
  /** A hold begins: the poster sinks in and the light gathers while the trailer loads under it; when the hold completes,
      `commit` is called and the card opens. */
  const charge = (t, commit) => {
    hideHint()
    close()
    if (!holdable(t)) return false
    warm(t)
    tile = t; scrollAt = scrollY
    const id = idOf(t), mine = ++seq
    // Nothing shows for the first moment (PREVIEW_WAIT_MS): a swipe that began on this poster is called off before then.
    lead = setTimeout(() => {
      lead = null
      if (mine !== seq) return
      stepAside(true)
      sink(t)
      lightGlow(t, PREVIEW_HOLD_MS)
    }, PREVIEW_WAIT_MS)
    // Once it is clearly a hold and not a tap, the trailer starts loading, unseen, under the poster. A show with no trailer
    // puts its light out early, and letting go then is an ordinary press.
    pre = setTimeout(() => { pre = null; prepare(t, id, mine) }, PREVIEW_WAIT_MS + PREVIEW_PREP_MS)
    timer = setTimeout(() => {
      timer = null
      if (mine !== seq) return
      opened = t
      pop(t)
      try { navigator.vibrate?.(15) } catch { /* not offered */ }
      commit?.()
      arm?.() // not ready yet: prepare arms itself when it is, since `opened` is set
      if (mine === seq && !playing) showLoading(t)
    }, PREVIEW_WAIT_MS + PREVIEW_HOLD_MS)
    return true
  }
  /* -- "Loading trailer…": from the moment a hold completes until the picture is moving, a pill at the foot of the poster (or
     the card it lifted out into) says the hold worked and the trailer is on its way. When there is none to be had, it says
     so for a moment instead of the light simply going out. */
  let loadPill = null
  const pill = (host, text, cls = '') => {
    const p = document.createElement('span')
    p.className = 'pv-hint pv-load ' + cls; p.setAttribute('aria-hidden', 'true'); p.setAttribute('role', 'status')
    p.innerHTML = `${cls ? '' : '<i class="pv-spin"></i>'}<span>${esc(text)}</span>`
    host.append(p)
    requestAnimationFrame(() => requestAnimationFrame(() => p.classList.add('on')))
    return p
  }
  const loadHost = (t) => stage?._wrap ? stage : $('.poster', t)
  const showLoading = (t) => { if (loadPill || playing) return; const h = loadHost(t); if (h) loadPill = pill(h, 'Loading trailer…') }
  const hideLoading = () => { const p = loadPill; loadPill = null; if (p) { p.classList.remove('on'); setTimeout(() => p.remove(), 300) } }
  const sorry = (t, text) => {
    const h = $('.poster', t)
    if (!h || !t.isConnected) return
    h.querySelector('.pv-load.no')?.remove()
    const p = pill(h, text, 'no')
    setTimeout(() => { p.classList.remove('on'); setTimeout(() => p.remove(), 300) }, 2200)
  }
  /* -- the hint: a show the highlight has rested on for a few seconds says how to play its trailer, in a pill at the foot
     of its poster, until the highlight moves on (or the hold begins). Only for a highlight the remote or the keyboard
     moved: a finger or a mouse has nothing that rests on a show. */
  let hint = null, hintT = null
  const hideHint = () => {
    clearTimeout(hintT); hintT = null
    const h = hint; hint = null
    if (h) { h.classList.remove('on'); setTimeout(() => h.remove(), 300) }
  }
  const hintFor = (t) => {
    hideHint()
    hintT = setTimeout(() => {
      hintT = null
      const id = idOf(t), poster = $('.poster', t)
      if (!poster || document.activeElement !== t || press || opened || stage || !id || !onHome() || noTrailer.has(id) || blocked()) return
      const h = hint = document.createElement('span')
      h.className = 'pv-hint'; h.setAttribute('aria-hidden', 'true')
      h.textContent = 'Hold OK for the trailer'
      poster.append(h)
      requestAnimationFrame(() => requestAnimationFrame(() => h.classList.add('on')))
    }, PREVIEW_HINT_MS)
  }
  document.addEventListener('focusin', (e) => {
    const t = e.target?.closest?.('#app .tile')
    if (t && e.target === t && (isTv || t.matches(':focus-visible'))) hintFor(t); else hideHint()
  })
  document.addEventListener('focusout', (e) => { if (e.target?.closest?.('#app .tile')) hideHint() })
  /** Pressed again while its trailer is open (or opening): the show's own page. */
  const toShow = (t) => { const id = idOf(t); close(); if (id) go(`#/series/${id}`) }
  async function prepare(t, id, mine) {
    /** Still being held, or opened: the person is waiting on this trailer, so a failure is said rather than shown as nothing. */
    const waiting = () => opened === t || press?.t === t
    // A trailer that was playing and then stopped (its stream broke off near the end) just shrinks back: "wouldn't start"
    // over a trailer that plainly did was the confusing part.
    const quit = (why) => { if (mine !== seq) return; if (why && waiting() && !playing) sorry(t, why); close() }
    if (!t.isConnected || !allowed(id)) return quit()
    let ids
    // The box may still be looking this show up (a show nobody has opened yet): asked again every couple of seconds while
    // the person is still holding or watching the card, rather than deciding at once that it has no trailer.
    for (let tries = 0; ; tries++) {
      try { ids = await trailerIdsOf(id) } catch { previewNote('ids', id); return quit('Couldn’t load the trailer') }
      if (mine !== seq) return
      if (ids !== null || tries >= 8) break
      await new Promise((r) => setTimeout(r, 2000))
      if (mine !== seq) return
    }
    if (!ids?.length) { if (ids) noTrailer.add(id); previewNote('none', id); return quit('No trailer for this show') }
    // The television plays Flix's own copy of the trailer (videoTrailer), never YouTube's player, so YouTube's script is
    // not waited for there.
    // When the box has refused its own copies three times in a row this visit, YouTube's player straight away (see toYouTube).
    const direct = isTv && !directRefusedNow()
    if (!direct) { try { await ytApi() } catch { previewNote('script', id); return quit('Couldn’t load the trailer') } }
    if (mine !== seq || !t.isConnected) return
    const poster = $('.poster', t)
    if (!poster) return quit()
    // The player is made inside the poster while the show is still held, invisible, and the card stays a poster until the
    // hold has completed and YouTube says the picture is moving: a trailer that never starts (refused, blocked, a codec the
    // set cannot play) leaves nothing but the light going out -- never a card blown up to 16:9 around a still.
    stage = document.createElement('span'); stage.className = 'pv-stage'; stage.setAttribute('aria-hidden', 'true')
    // The player itself is never invisible: a WebView can leave a video that started playing inside an opacity-0 frame with no
    // picture layer at all, so YouTube's clock runs and reports "playing" while its cover image is all that is ever drawn --
    // which is what the television showed. Instead a veil with the poster's own picture lies over the player and is what
    // fades away once the trailer is moving (and back, on the way out).
    stage.innerHTML = '<span class="pv-pane"><span id="pvt"></span><span class="pv-veil"></span></span>'
    const art = $('img', poster), veil = $('.pv-veil', stage)
    const float = !isTv && pvFloatMq.matches
    const artUrl = art?.currentSrc || art?.src ? `url("${String(art.currentSrc || art.src).replace(/"/g, '%22')}")` : ''
    // Lifted out on a phone, the box is 16:9 from the start, so the trailer's own still covers it (the poster under it if that fails).
    const still = `url("/api/art/${id}/trailer")`
    if (float) veil.style.backgroundImage = [still, artUrl].filter(Boolean).join(', ')
    else {
      // Opened out in its row the box is 16:9, and the trailer's still fills it then (grow); fetched now, so it is there.
      stage._still = still
      try { new Image().src = `/api/art/${id}/trailer` } catch { /* only a head start */ }
      if (artUrl) veil.style.backgroundImage = artUrl
      else veil.style.background = getComputedStyle(poster).background
    }
    if (float) {
      // Its own layer on the page, not inside the poster: a transformed ancestor would pin a fixed box to the tile, not the screen.
      const wrap = document.createElement('div'); wrap.className = 'pv-float'; wrap.setAttribute('aria-hidden', 'true')
      // Waiting, unseen and untouchable (pv-pre), until the hold completes.
      wrap.classList.add('pv-pre')
      wrap.append(stage); stage._wrap = wrap; document.body.append(wrap)
      // A tap on the trailer opens the show; a tap on the dimmed page around it puts it away.
      wrap.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (stage === myStage && myStage.contains(e.target)) toShow(t); else if (stage === myStage) close() })
    } else poster.append(stage)
    const myStage = stage
    let n = 0, cur = ids[0], last = null, said = false, grownAt = 0
    /** moving: YouTube has said it is playing. ready: it has played long enough to be shown. committed: the hold completed. */
    let moving = false, ready = false, committed = false
    /** The card opens out: once the hold has completed and the picture is moving, whichever comes last. On a television it
        opens the moment the hold completes, the light still going round it, so the hold visibly did something while the
        trailer finishes loading -- the picture fades in over the opened card as soon as it is moving. */
    const growNow = () => { if (grownAt || !committed || (!moving && !isTv)) return; grownAt = Date.now(); if (!float) grow(t) }
    /** It leaps out of the poster: the card starts exactly over the poster, small, and springs to the middle of the screen
        (and snaps back into it on the way out). Measured where it already lies, waiting. */
    const leap = () => {
      const wrap = myStage._wrap
      if (!wrap) return
      const from = poster.getBoundingClientRect(), to = myStage.getBoundingClientRect()
      if (to.width && from.width) {
        myStage.style.setProperty('--fx', `${Math.round(from.left + from.width / 2 - (to.left + to.width / 2))}px`)
        myStage.style.setProperty('--fy', `${Math.round(from.top + from.height / 2 - (to.top + to.height / 2))}px`)
        myStage.style.setProperty('--fs', String(Math.max(0.15, Math.min(1, from.width / to.width)).toFixed(3)))
      }
      wrap.classList.remove('pv-pre'); wrap.classList.add('pv-in')
    }
    /** The player's own answer to "what were you doing", else the last state it reported. */
    const pstate = () => { try { const s = player?.getPlayerState?.(); return typeof s === 'number' ? s : last } catch { return last } }
    const next = () => { if (++n < ids.length) { cur = ids[n]; said = false; try { player.loadVideoById({ videoId: ids[n] }) } catch { close() } } else quit('The trailer wouldn’t start') }
    /** One line per attempt, on the error YouTube reported or when the wait runs out with no picture (see trailerDiag). */
    const say = (code) => { if (said) return; said = true; trailerDiag('preview', cur, code, pstate()) }
    /** At its end the card shrinks back to the poster, the highlight still on it, rather than playing the trailer again. */
    const again = () => { if (mine === seq) close() }
    /** Shown once it has played for a moment AND the card has finished opening out, so the picture fades into a still box. */
    const live = () => { settling = null; ready = true; reveal() }
    const reveal = () => {
      if (mine !== seq || playing || showT || !ready || !committed || !grownAt) return
      clearTimeout(giveUp); giveUp = null
      showT = setTimeout(() => {
        showT = null
        if (mine !== seq) return
        playing = true; hideLoading(); t.classList.add('pv-live'); myStage.classList.add('pv-live'); myStage._wrap?.classList.add('pv-live'); popGlow(); trailerStarted()
        // The sound swells in under the picture as it fades up, and the billboard's trailer steps aside meanwhile.
        sound?.up()
        stepAside(true)
        // What YouTube says it is doing a few seconds in, the first time on this page: a trailer that "plays" without a
        // picture reads as the quality it chose, its clock and how much it has loaded, rather than as nothing at all.
        setTimeout(() => {
          if (mine !== seq || !player) return
          const ask = (f) => { try { return player[f]?.() ?? null } catch { return null } }
          previewNote('playing', id, { video: String(cur).slice(0, 24), state: pstate(), quality: ask('getPlaybackQuality'), time: ask('getCurrentTime'), duration: ask('getDuration'), loaded: ask('getVideoLoadedFraction'), ua: navigator.userAgent.slice(0, 200) })
        }, 3000)
        // Put away a moment before the end, so the last thing seen is the trailer and not YouTube's replay mark.
        endWatch = setInterval(() => {
          try { const d = player?.getDuration?.(), c = player?.getCurrentTime?.(); if (d > 0 && c > 0 && d - c < PREVIEW_END_TRIM_S) again() } catch { /* not ready */ }
        }, 250)
      }, float ? 0 : Math.max(0, grownAt + PREVIEW_GROW_MS - Date.now()))
    }
    /** The hold has completed: the card opens now if the picture is already moving (the usual case: it has been loading
        through the hold), else the moment it is. */
    const commitNow = () => {
      if (mine !== seq || committed) return
      committed = true; arm = null
      // A picture that is moving by then has started, however its settling went: it is shown, not given up on.
      // While the box is still fetching its own copy (DIRECT_WAIT_MS), that wait is let run out first.
      const giveUpNow = () => {
        if (mine !== seq || playing) return
        if (viaDirect && Date.now() - directSince < DIRECT_WAIT_MS) { giveUp = setTimeout(giveUpNow, 1000); return }
        if (moving) { settling?.(); live(); return }
        say(null); quit('The trailer wouldn’t start')
      }
      giveUp = setTimeout(giveUpNow, isTv ? PREVIEW_GIVE_UP_MS * 2.5 : PREVIEW_GIVE_UP_MS)
      if (float) { leap(); if (loadPill && loadPill.parentNode !== myStage) { loadPill.remove(); loadPill = null; showLoading(t) } }
      growNow(); reveal()
    }
    arm = commitNow
    if (opened === t) commitNow() // the hold completed while this was still loading
    const events = {
      // The player is never somewhere the remote can land: keys sent into it would stop reaching Flix's own navigation.
      onReady: (e) => { e.target.mute(); if (mine === seq) sound = trailerSound(e.target); try { e.target.getIframe?.()?.setAttribute('tabindex', '-1') } catch { /* fine */ } try { e.target.playVideo() } catch { /* not ready */ } },
      // Playing: the card opens out now, and the picture is revealed once it has played for a moment, so YouTube's
      // play/pause mark never shows (see ytSettled). Ended: back to the start. Paused by something else: put away.
      onStateChange: (e) => {
        last = e.data
        if (mine !== seq) return
        if (e.data === 2 && sound?.refused()) return // the browser would not have sound yet: carry on silently
        if (e.data === 1) { moving = true; clearTimeout(directWait); if (viaDirect) { previewNote('direct-ok', id); directFails = 0 } growNow(); reveal(); if (!playing && !ready) settling ??= ytSettled(player, () => last, live, viaDirect ? 0.2 : 0.8) }
        else if (e.data === 0) { if (playing) again(); else close() }
        else if (e.data === 2 && playing) close()
      },
      onError: (e) => { if (playing) { say(e?.data); return close() } if (viaDirect) return toYouTube(String(e?.data ?? 'error')); say(e?.data); next() },
    }
    const youTube = () => {
      player = new YT.Player('pvt', { videoId: cur, host: 'https://www.youtube-nocookie.com',
        playerVars: { ...ytIdentity(), autoplay: 1, mute: 1, controls: 0, disablekb: 1, fs: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3, cc_load_policy: 0 },
        events })
    }
    let viaDirect = false, directWait = null, directSince = 0
    /** Flix's own copy could not be played (none to be had, or it never started): YouTube's player takes its place -- except
     * on the television, which tries the show's next trailer instead. */
    const toYouTube = async (why) => {
      if (!viaDirect || mine !== seq) return
      clearTimeout(directWait)
      previewNote('direct-fail', id, { reason: String(why).slice(0, 60) })
      if (why === 'video:4' && ++directFails === 3) directOffAt = Date.now() // three in a row: not asked again for a while
      sound?.cancel(); sound = null
      try { player?.destroy?.() } catch { /* gone */ }
      player = null; last = null; moving = false
      if (!myStage.isConnected) return
      const ph = document.createElement('span'); ph.id = 'pvt'; ($('.pv-pane', myStage) ?? myStage).prepend(ph)
      if (playing && tvApp()) return close() // it was playing and broke off: the card simply closes
      // In the TV app the show's next trailer is tried as Flix's own copy first; with none left (or the box refusing them all),
      // YouTube's player, from the first. It shows nothing until its picture is moving.
      if (tvApp() && !directRefusedNow() && ++n < ids.length) { cur = ids[n]; directSince = Date.now(); player = videoTrailer(ph, `/api/trailer/${id}/video?v=${encodeURIComponent(cur)}`, events); directWait = setTimeout(() => toYouTube('slow'), DIRECT_WAIT_MS); return }
      if (tvApp()) { n = 0; cur = ids[0] }
      viaDirect = false
      try { await ytApi() } catch { previewNote('script', id); return quit() }
      if (mine === seq && myStage.isConnected) youTube()
    }
    if (direct) {
      viaDirect = true; directSince = Date.now()
      player = videoTrailer($('#pvt', myStage), `/api/trailer/${id}/video?v=${encodeURIComponent(cur)}`, events)
      // Nothing moving after this long (the box is still asking YouTube, or the TV cannot decode it): the next one, or none.
      directWait = setTimeout(() => toYouTube('slow'), DIRECT_WAIT_MS)
    } else youTube()
  }
  const tileOf = (e) => e.target?.closest?.('#app .tile')
  /** Inside the open trailer: its tile, or the card it lifted out into. */
  const onOpened = (target) => !!opened && (opened.contains(target) || !!stage?._wrap?.contains(target))

  /* -- the hold itself: a finger, the mouse, or the remote's OK button -- */
  /** The press in progress: its tile, where it started (a finger or the mouse), and how. */
  let press = null
  /** The tile whose hold has completed under a finger or the mouse: the click that letting go makes is not a press of it. */
  let held = null
  const endPress = () => { press = null }
  /** Moved, or went somewhere else, before the hold completes: no trailer. The click that follows, if any, opens the show. */
  const abandon = () => { if (press && !opened) close(); endPress() }
  /**
   * The button or finger comes up. A quick press is a tap: no trailer, and the show opens (true). Held past
   * PREVIEW_INTENT_MS it was a hold let go a moment early: the hold carries on by itself to the trailer, the click that
   * letting go makes is swallowed, and the show does not open (false).
   */
  const letGo = () => {
    if (!press) return true
    if (opened || press.released || Date.now() - press.at < PREVIEW_WAIT_MS + PREVIEW_INTENT_MS) { abandon(); return true }
    press.released = true
    if (press.via !== 'key') { const t = press.t; held = t; setTimeout(() => { if (held === t) held = null }, 600) }
    return false
  }
  const startPress = (t, x, y, via) => {
    held = null
    if (onOpened(t)) { press = null; return } // pressing the open trailer: the click will open its page
    press = { t, x, y, via, at: Date.now() }
    if (!charge(t, () => { if (via !== 'key' && !press?.released) held = t; endPress() })) press = null
  }
  const moved = (x, y) => { if (press && press.via !== 'key' && !press.released && Math.hypot(x - press.x, y - press.y) > 10) abandon() }
  /** When the page or a row last scrolled. A swipe is a scroll, up and down or side to side: any scroll while a finger or the
      mouse is holding a show calls the hold off (the finger's own movement can be too little, or come too late, to tell), and a
      finger put down on a poster while the rows are still gliding from a flick is catching the scroll, not holding a show. */
  let scrolledAt = 0
  document.addEventListener('scroll', () => {
    scrolledAt = Date.now()
    if (press && press.via !== 'key' && !press.released && !opened) abandon()
  }, { capture: true, passive: true })

  // A finger.
  document.addEventListener('touchstart', (e) => {
    const t = e.touches.length === 1 && Date.now() - scrolledAt > 120 ? tileOf(e) : null
    if (t) { const { clientX: x, clientY: y } = e.touches[0]; startPress(t, x, y, 'touch') }
    else { abandon(); held = null; if (opened && !onOpened(e.target)) close() }
  }, { passive: true })
  document.addEventListener('touchmove', (e) => { const p = e.touches[0]; if (p) moved(p.clientX, p.clientY) }, { passive: true })
  // A tap opens the show from here rather than waiting for the browser's click: a phone makes no click for a finger held
  // past its own long-press time (Android's is about 400-500 ms), so a slower tap -- let go before it had become a hold --
  // did nothing at all, neither the show nor its trailer, and had to be tapped again. The browser's own click is cancelled,
  // so the show is opened once.
  document.addEventListener('touchend', (e) => {
    if (press?.via !== 'touch' || press.released) return
    const t = press.t
    if (letGo() && e.cancelable && t.isConnected) { e.preventDefault(); t.click() }
  })
  // A real phone takes a held finger over for its own long-press (Android's is 400 ms) and cancels the touch: a finger that
  // has not moved and has been down that long is a hold, so it carries on to the trailer. A cancel that early in a touch is
  // something else (a second finger, the system) and is not a hold.
  document.addEventListener('touchcancel', () => { if (press?.via === 'touch' && Date.now() - press.at < 250) abandon() }, { passive: true })
  // The mouse (a finger also makes pointer events, handled above as touches).
  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') return
    const t = e.button === 0 ? tileOf(e) : null
    if (t) startPress(t, e.clientX, e.clientY, 'mouse')
    else { abandon(); if (opened && !onOpened(e.target)) close() }
  })
  document.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') moved(e.clientX, e.clientY) }, { passive: true })
  document.addEventListener('pointerup', (e) => { if (e.pointerType === 'mouse' && press?.via === 'mouse' && !press.released) letGo() })
  // Captured on the document, so neither the link nor a tile's own onclick sees the click that ends a hold -- and a press of
  // the open trailer opens the show's page (a Continue Watching card would otherwise start the episode).
  document.addEventListener('click', (e) => {
    // The WebView's own click for an OK the app has already told the page about (a WebView may turn the press into a click
    // rather than, or as well as, a keydown and keyup): the page has acted on it already. Flix's own click, for an OK let
    // go before the hold completed, is made from script, so it is not a trusted event and goes through.
    if (nativeOk && e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); return }
    if (held) { held = null; e.preventDefault(); e.stopPropagation(); return }
    if (opened && opened.contains(e.target)) { e.preventDefault(); e.stopPropagation(); toShow(opened) }
  }, true)
  // A held show is not something to drag, nor to open the long-press menu for ("Open in new tab" would cover the trailer).
  document.addEventListener('dragstart', (e) => { if (tileOf(e)) e.preventDefault() })
  document.addEventListener('contextmenu', (e) => { if (held || press || opened || (e.pointerType !== 'mouse' && tileOf(e))) e.preventDefault() })

  // The remote: OK held on a show. Its press would open the show on the way down, so that is held back, and given back on
  // the way up if it was let go before the hold completed. OK on the open trailer opens the show's page.
  const isOk = (e) => e.key === 'Enter' || e.key === 'Select' || e.keyCode === 23
  /*
   * The app on a television says when OK really goes down and comes up (MainActivity.dispatchKeyEvent calls __flixOk). On a
   * Google TV a held OK showed no light and letting go opened the show, although the same page holds fine in Chromium with
   * real key input and spatial navigation on (preview-row.test.ts): the WebView's own key events for the remote's centre
   * button are not what the page can time a hold by. So the hold starts on the app's word, and the WebView's own OK keydown,
   * keyup and click for that press -- however late they come -- are swallowed (nativeOk), so they neither open the show
   * under an opened trailer nor press whatever the show's page has focused by the time they arrive.
   */
  let nativeOk = null
  /** The press `m` is over on both sides: OK is the WebView's again, after a moment for a click that trails its keyup. */
  const doneOk = (m) => setTimeout(() => { if (nativeOk === m) nativeOk = null }, 150)
  const focusedTile = () => { const a = document.activeElement, t = a?.closest?.('#app .tile'); return t && a === t ? t : null }
  window.__flixOk = (down) => {
    if (down) {
      nativeOk = null
      const t = focusedTile()
      // Once a page load, whether the app's word arrived and on what: the log then says the bridge is there at all.
      const near = t ?? document.activeElement?.closest?.('#app .tile')
      previewNote('remote-ok', near ? idOf(near) : null, { onTile: !!t, focus: document.activeElement?.tagName ?? null, opened: !!opened })
      if (!t) return false
      if (opened === t) { nativeOk = {}; toShow(t); return true }
      if (press || !holdable(t)) return false
      nativeOk = {}
      startPress(t, 0, 0, 'key')
      return true
    }
    const mine = nativeOk
    if (!mine) return false
    // The WebView's own keydown, click and keyup for this press may still be on their way -- on a Google TV they only come
    // when OK is let go, and while the page is busy (the first trailer of a visit, still loading) they came over a second
    // late: past the 0.8 s this used to wait, they landed as a press of the open trailer and opened the show. So they are
    // swallowed until the WebView's own keyup for the press has come through (doneOk), or four seconds at the most.
    mine.up = true
    if (mine.webUp) doneOk(mine)
    else setTimeout(() => { if (nativeOk === mine) nativeOk = null }, 4000)
    if (press?.via === 'key' && !press.released) { const t = press.t; if (letGo() && t.isConnected) t.click() } // let go before the hold completed
    return true
  }
  document.addEventListener('keydown', (e) => {
    if (nativeOk && isOk(e)) { e.preventDefault(); e.stopImmediatePropagation(); return }
    const t = isOk(e) && !e.altKey && !e.ctrlKey && !e.metaKey ? e.target?.closest?.('#app .tile') : null
    if (t && e.target === t) {
      if (opened === t) { e.preventDefault(); e.stopPropagation(); if (!e.repeat) toShow(t); return }
      if (press?.via === 'key' && press.t === t) { e.preventDefault(); return } // the remote repeating a held button
      if (!e.repeat && holdable(t)) { e.preventDefault(); startPress(t, 0, 0, 'key'); return }
      return
    }
    // Back puts the open trailer away and stays on the page; any other key is going somewhere else.
    if ((e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') && (opened || stage)) { e.preventDefault(); e.stopPropagation(); endPress(); close(); return }
    if (press?.via === 'key') abandon()
    if (opened || glow || stage) close()
  }, true)
  document.addEventListener('keyup', (e) => {
    if (nativeOk && isOk(e)) {
      e.preventDefault(); e.stopImmediatePropagation()
      // The WebView's last word on this press. Before the app's own "let go" (it can overtake it), that is waited for too.
      const m = nativeOk; m.webUp = true; if (m.up) doneOk(m)
      return
    }
    if (!isOk(e) || press?.via !== 'key' || press.released) return
    const t = press.t
    e.preventDefault()
    if (letGo() && t.isConnected) t.click()
  }, true)
  // The highlight moving to anything else is going somewhere else, too -- but not the player itself taking focus as it
  // loads (a WebView can hand an iframe or a video the focus): that is put back on the show, and the trailer carries on.
  document.addEventListener('focusin', (e) => {
    const mine = opened ?? press?.t
    if (!mine || e.target === mine) return
    if (e.target?.closest?.('.pv-stage, .pv-float')) { mine.focus({ preventScroll: true }); return }
    endPress(); close()
  })

  previewBack = () => { if (!opened && !stage) return false; endPress(); close(); return true }
  addEventListener('wheel', () => { if (opened || stage) close() }, { passive: true })
  // Only once there is a player: moving the remote's highlight to another row scrolls the page.
  // A scroll of a few pixels is not one (a television nudges the page as the highlight settles): only a real move away.
  addEventListener('scroll', () => { if (stage && !stage._wrap && Math.abs(scrollY - scrollAt) > 60) close() }, { passive: true })
  addEventListener('hashchange', () => { endPress(); close(); hideHint() })
  document.addEventListener('visibilitychange', () => { if (document.hidden) { endPress(); close() } })
}
tilePreviews()

/* ---------- the idle sit-back slideshow ---------- */
/**
 * Every show's title logo at the same visual size. Fitting each into one box, at whatever size the picture came in, made a
 * long, thin logo run the full width and a squarish one the full height, so a few looked far bigger than the rest. Instead
 * the size is worked out from the logo's shape: a wide one comes out wider and shorter, a compact one narrower and taller,
 * and they weigh about the same on screen; the old box stays as a limit. Width and height are set together from the picture's own shape, so nothing is ever stretched.
 */
/**
 * Cut away the see-through margin round a title logo, so the size worked out for it (logoSize) is the size of the lettering
 * and not of a box with the lettering somewhere inside it. Returns true when a cropped copy is on its way (the image then
 * loads again with it and `again` is not needed), false when there was nothing worth cutting -- a logo with no margin, or
 * one with no transparency at all.
 */
function trimLogo(img, again) {
  try {
    const W = img.naturalWidth, H = img.naturalHeight, k = Math.min(1, 1200 / Math.max(W, H)), forShow = img._for
    const w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k))
    const c = document.createElement('canvas'); c.width = w; c.height = h
    const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, w, h)
    const d = g.getImageData(0, 0, w, h).data, on = (x, y) => d[(y * w + x) * 4 + 3] > 12
    const rowOn = (y) => { for (let x = 0; x < w; x++) if (on(x, y)) return true; return false }
    const colOn = (x, y0, y1) => { for (let y = y0; y <= y1; y++) if (on(x, y)) return true; return false }
    let t = 0; while (t < h && !rowOn(t)) t++
    if (t >= h) return false // nothing drawn at all
    let b = h - 1; while (b > t && !rowOn(b)) b--
    let l = 0; while (l < w && !colOn(l, t, b)) l++
    let r = w - 1; while (r > l && !colOn(r, t, b)) r--
    const cw = r - l + 1, ch = b - t + 1
    if (cw >= w * .97 && ch >= h * .97) return false // next to no margin: leave it be
    const sx = l / k, sy = t / k, sw = cw / k, sh = ch / k
    const out = document.createElement('canvas'); out.width = Math.round(sw); out.height = Math.round(sh)
    out.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, out.width, out.height)
    out.toBlob((blob) => {
      if (img._for !== forShow) return // the slideshow has moved on to another show's logo
      if (!blob) { again(); return }
      if (img._blob) URL.revokeObjectURL(img._blob)
      img._blob = URL.createObjectURL(blob); img.src = img._blob
    }, 'image/png')
    return true
  } catch { return false } // a picture the page may not read (another site's): shown as it is
}

/**
 * Every show's title logo the same visual size: the same area of lettering (after trimLogo has cut its empty margin away),
 * in one box at most 30% of a 16:9 screen wide and 7.5% of it tall. A one-line wordmark is then long and low and a stacked
 * one short and tall, but neither looks bigger than the other -- which a height falling only a little as the logo widened
 * did not manage: square, stacked logos came out far bigger than the rest.
 */
function logoSize(img) {
  const r = img.naturalWidth / img.naturalHeight
  if (!(r > 0) || !isFinite(r)) return
  const u = Math.min(innerWidth, innerHeight * 16 / 9) / 100 // one percent of a 16:9 screen, whatever the window's shape
  const area = 150 // in u²: a 4:1 logo is 24.5 x 6.1
  let w = Math.sqrt(area * r), h = w / r
  const k = Math.min(1, 30 / w, 7.5 / h)
  img.style.width = Math.round(w * k * u) + 'px'; img.style.height = Math.round(h * k * u) + 'px'
}

/**
 * The screensaver's shows, the ones this person is most likely to want first: Picked for you (their thumbs and what they
 * finished), Because you watched, what is new in a show they finished, then My List and what is ready on the box. Only after
 * those come the billboard and the rows everybody gets (Trending, the services' rows), so a short or empty history still
 * fills the screen. Duplicates are dropped by artSlideshow, keeping the first.
 */
function likelyFirst(home, featured) {
  return [...(home.picked ?? []), ...(home.because?.series ?? []), ...(home.returning ?? []), ...(home.myList ?? []), ...(home.ready ?? []),
    ...(featured ? [featured] : []), ...(home.sections || []).flatMap((sec) => sec.series)]
}
/** Every slideshow alive right now (the home page's, and the player's own), so a trailer starting can put them all away. */
const artShows = new Set()
/** Trailers playing on this page right now: the billboard's and a row's. Two moving pictures on one screen -- a trailer
    playing under a slideshow of posters fading over it -- is neither of them, so the slideshow keeps away while one plays. */
let trailersOn = 0
const trailerStarted = () => { trailersOn++; for (const s of artShows) s.hide() }
const trailerStopped = () => { trailersOn = Math.max(0, trailersOn - 1); if (!trailersOn) for (const s of artShows) s.arm() }
/** Where a slideshow of artwork belongs: a television, or a window big enough to be watched from a sofa. A phone never shows it. */
const bigScreen = () => isTv || matchMedia('(min-width: 1100px)').matches
/** Long enough that nobody reading the page sees it appear under them. */
const ART_IDLE_MS = 45_000
/** How long one picture stays up before the next fades over it: fifteen seconds, then a slow cross-fade (ART_FADE_S in
    style.css, 4 s) -- a picture you can look at, not a carousel. */
const ART_HOLD_MS = 15_000
let artShow = null

/**
 * The top shows' posters, one at a time, fading in and out on a screen nobody has touched for a while -- what a television
 * left on the home screen does. The next poster is fetched while the one before it is still up, so there is never a burst
 * of requests, and any input at all takes it away at once. Returns its stop(), or null when it must not run.
 */
/** `opts.manual`: the caller starts and stops it (the player's idle timer), so it never arms itself on input;
    `opts.parent`: where the overlay lives (inside the player, above the picture, instead of on the body). */
function artSlideshow(items, opts = {}) {
  if (rmq.matches || !bigScreen()) return null
  const show = [...new Map((items || []).filter((s) => s && s.id != null).map((s) => [s.id, s])).values()].slice(0, 12)
  if (show.length < 2) return null
  const box = document.createElement('div')
  box.className = 'arts'
  box.setAttribute('aria-hidden', 'true')
  // Laid out the way a television's own streaming app idles: the art fills the screen, the show's title (its own logo when
  // TMDB has one, else its name) sits at the bottom left with three words about it underneath, and Flix's mark is at the
  // bottom right.
  box.innerHTML = [0, 1].map(() => '<div class="arts-l"><img class="arts-p" alt=""><i class="arts-shade"></i><div class="arts-info"><img class="arts-logo" alt=""><b class="arts-t"></b><div class="arts-tags"></div></div></div>').join('')
    + `<div class="arts-brand">${I.logo}<span>Flix</span></div>`
  const lay = [...box.querySelectorAll('.arts-l')]
  const warm = new Map()
  let n = 0, front = 1, idle = null, hold = null, on = false, stopped = false, armedAt = 0, misses = 0, drawSeq = 0
  // 'clean': pictures with no writing on them, and a show with none is passed by. Only when not one show in the library
  // has one (no artwork source reachable) does the slideshow fall back to the shows' usual wide pictures.
  let wideKind = 'clean'

  /** The next picture, fetched now: the change is then only a fade, and the server sees one request per slide. */
  const preload = (s) => {
    if (warm.has(s.id)) return
    const im = new Image()
    im.src = `/api/art/${s.id}/${wideKind}` // the wide picture is what is shown: one with no writing on it
    // The title logo too, so the next slide's name is ready when it fades in (a show without one answers 404 and gets its name in text).
    const lg = new Image(); lg.src = `/api/art/${s.id}/logo`; im._logo = lg
    warm.set(s.id, im)
    if (warm.size > 4) { const [oldest] = warm.keys(); if (oldest !== s.id) warm.delete(oldest) }
  }
  const draw = () => {
    const s = show[n], back = 1 - front, el = lay[back], img = $('img', el)
    // A picture with no writing on it: the show's name is set at the bottom left in its own lettering (the logo), and a
    // backdrop with the title printed across it said it twice, in two places.
    const wide = `/api/art/${s.id}/${wideKind}`
    const info = $('.arts-info', el), logo = $('.arts-logo', el)
    $('.arts-t', el).textContent = s.name || ''
    $('.arts-tags', el).innerHTML = (s.tags || []).slice(0, 3).map((w) => `<span>${esc(w)}</span>`).join('<i aria-hidden="true"></i>')
    // Neither the logo nor the name shows until it is known which: a name that is swapped for a logo a moment later is a flicker.
    info.classList.remove('has-logo', 'no-logo')
    // Trimmed of the empty margin some logos carry first (trimLogo swaps in the cropped picture, which loads again), then sized.
    logo.onload = () => {
      if (logo.naturalWidth <= 1) { info.classList.add('no-logo'); return }
      if (!logo._trimmed) { logo._trimmed = true; if (trimLogo(logo, () => { if (logo._for === s.id) logo.onload() })) return }
      logoSize(logo); info.classList.add('has-logo')
    }
    logo._trimmed = false; logo._for = s.id
    // A name in text: a long one is set smaller rather than running to three or four lines.
    const nm = s.name || '', longest = Math.max(nm.length * .62, ...nm.split(/\s+/).map((w) => w.length))
    $('.arts-t', el).style.fontSize = longest > 13 ? `max(24px, calc(${(13 / longest).toFixed(3)} * var(--arts-t)))` : ''
    logo.onerror = () => info.classList.add('no-logo')
    logo.alt = s.name || ''
    logo.src = `/api/art/${s.id}/logo`
    // Wide art only, filling the screen and drifting from right to left the way a television idles. A show with no wide
    // picture of its own is skipped: its poster held in the middle over a blur of itself was two copies of one poster.
    // The slide is only faded in once its picture has arrived, so a missing one is never seen at all.
    img.className = 'arts-p'
    // One picture that 404s (a show with no artwork) or 401s (a session that has expired on a television left idle) must
    // not walk the whole list at network speed for ever: a run of failures with no picture in between takes the
    // slideshow away. A picture that does arrive clears the count, so one missing among the others is not a run.
    // The count is NOT reset here, in draw(): that reset was what made the run impossible to complete.
    const mine = ++drawSeq
    img.onload = () => {
      if (!on || mine !== drawSeq) return
      misses = 0
      // The two layers are reused, so the drift has to be started again for each slide: without this the picture arrives
      // already part-way through the pan it did last time, or not moving at all. The read of offsetWidth is what makes the
      // browser settle the plain class before the drifting one goes on, so the animation really does begin here.
      void img.offsetWidth
      img.className = 'arts-p cover'
      el.classList.add('on')
      lay[front].classList.remove('on')
      front = back
      preload(show[(n + 1) % show.length])
      hold = setTimeout(() => { n = (n + 1) % show.length; draw() }, ART_HOLD_MS)
    }
    img.onerror = () => {
      if (!on || mine !== drawSeq) return
      clearTimeout(hold)
      n = (n + 1) % show.length
      if (++misses > show.length) {
        misses = 0
        if (wideKind === 'clean') { wideKind = 'banner'; warm.clear(); draw(); return } // no show has a picture without writing
        hide(); return // nothing to show at all: leave the page alone
      }
      draw()
    }
    img.src = wide
  }
  const start = () => {
    if (stopped || on || document.hidden) return
    // A trailer is playing: it is the picture on this screen. Look again once it should be over.
    if (trailersOn) { clearTimeout(idle); idle = setTimeout(start, ART_HOLD_MS); return }
    on = true
    misses = 0
    box.classList.add('on')
    draw()
  }
  const hide = () => {
    if (!on) return
    on = false
    clearTimeout(hold)
    box.classList.remove('on')
    lay.forEach((e) => e.classList.remove('on'))
  }
  const arm = () => { clearTimeout(idle); if (!stopped && !on) idle = setTimeout(start, ART_IDLE_MS) }
  // Any input at all: a remote's arrow key, a finger, a mouse, a wheel. The overlay goes at once, and the count starts
  // again. Re-arming at most once a second, because a drag is thousands of pointer moves.
  const touched = () => {
    if (on) hide()
    if (opts.manual) return // manual mode: the owner (the player) decides when it may come back
    const now = Date.now()
    if (now - armedAt > 1000) { armedAt = now; arm() }
  }
  const seen = () => { if (document.hidden) hide(); else if (!opts.manual) arm() }
  const events = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll']
  ;(opts.parent || document.body).appendChild(box)
  events.forEach((e) => addEventListener(e, touched, true))
  addEventListener('visibilitychange', seen)
  if (!opts.manual) arm()
  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(idle)
    clearTimeout(hold)
    artShows.delete(ctl)
    events.forEach((e) => removeEventListener(e, touched, true))
    removeEventListener('visibilitychange', seen)
    box.remove()
  }
  const ctl = { stop, start, hide, arm }
  artShows.add(ctl)
  return ctl
}

/* ---------- series ---------- */
let ytLoading
/** YouTube's player script (its error events tell us a video is private or unavailable), fetched the first time a trailer is played. */
const ytApi = () => ytLoading ??= new Promise((ok, no) => {
  if (window.YT?.Player) return ok()
  const sc = document.createElement('script'); sc.src = 'https://www.youtube.com/iframe_api'
  sc.onerror = () => { ytLoading = null; no(new Error('blocked')) }
  window.onYouTubeIframeAPIReady = ok
  document.head.append(sc)
})
/* ---------- saving where you are ----------
 * The player writes its position every ten seconds and once more on the way out. On 2026-11-30 one of those writes took
 * 14 s to be answered while the box was busy, and nothing stopped the next one going out behind it: two in flight can
 * land in either order, so an older position could overwrite a newer one, and the show page opened before either had
 * landed and offered to resume the episode before. So: one write in flight at a time; while it is out, only the newest
 * position for each file waits behind it (older ones are dropped, never sent late); each write is sent with keepalive, so
 * leaving the page does not cancel it; and the show page waits a moment for the last one, and otherwise trusts what this
 * device just played (freshCurrent). */
/* progress-begin */
const progressWaiting = new Map()
let progressBusy = null, lastPlayed = null
function saveProgress(body, where) {
  if (where && !body.ended) lastPlayed = { ...where, at: Date.now() }
  else if (where && lastPlayed?.seriesId === where.seriesId) lastPlayed = null // finished: the server moves on to the next one
  progressWaiting.delete(`${body.torrentId}:${body.fileIndex}`) // re-inserted last, so files go out in the order they were left
  progressWaiting.set(`${body.torrentId}:${body.fileIndex}`, body)
  return (progressBusy ??= (async () => {
    while (progressWaiting.size) {
      const [key, next] = progressWaiting.entries().next().value
      progressWaiting.delete(key)
      const t0 = Date.now()
      // A write that hangs (Wi-Fi gone quiet, a phone asleep, the box overloaded) used to hold every later position behind it
      // until the browser gave up on the socket, minutes later. Each one now gets 15 seconds. A write that fails or times out
      // is tried again, a few times and a little later each time, unless a newer position for the same file is already
      // waiting: that one carries the position anyway.
      let failed = false
      try {
        const r = await fetch('/api/progress', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(next), keepalive: true, cache: 'no-store', signal: progressSignal(15000) })
        failed = !!r && !r.ok && r.status >= 500 // a refusal (signed out, say) is not going to change by trying again
      } catch { failed = true }
      const took = Date.now() - t0
      if (took > 5000) clog('slowapi', {}, { path: '/api/progress', ms: took, waiting: progressWaiting.size })
      const tries = (progressTries.get(next) ?? 0) + 1
      if (failed && tries < 4 && !progressWaiting.has(key)) {
        progressTries.set(next, tries)
        // Back in at the front, so files still go out in the order they were left.
        const rest = [...progressWaiting]; progressWaiting.clear(); progressWaiting.set(key, next); for (const [k, b] of rest) progressWaiting.set(k, b)
        await new Promise((r) => setTimeout(r, 2000 * tries))
      }
    }
    progressBusy = null
  })())
}
const progressTries = new WeakMap()
/** Aborts a request after `ms`. AbortSignal.timeout where the browser has it, a timer where it does not (older WebViews). */
const progressSignal = (ms) => {
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) return AbortSignal.timeout(ms)
  const ac = new AbortController(); setTimeout(() => ac.abort(), ms); return ac.signal
}
/** Resolves once the writes in flight have landed, or after `ms`, whichever is first. */
const progressSettled = (ms) => (progressBusy ? Promise.race([progressBusy, new Promise((r) => setTimeout(r, ms))]) : Promise.resolve())
/** The server's `current` for a show, unless this device has played an episode of it since that the server has not heard
    about yet (a write still on its way): then that episode. Only for a few minutes, and never past a finished one. */
function freshCurrent(seriesId, current) {
  const l = lastPlayed
  if (!l || String(l.seriesId) !== String(seriesId) || Date.now() - l.at > 5 * 60_000 || !progressBusy) return current
  return { ...(current ?? {}), season: l.season, label: l.label }
}

/* progress-end */

/**
 * The episode a show opens on: the one this person is in (the server's `current`), else the first available episode not yet
 * watched. Shared by the show page's Resume and the billboard's Play, so both start the same episode.
 */
function nextEpisode(episodes, current) {
  const resume = current ? episodes.find((e) => e.season === current.season && e.label === current.label && e.available) : null
  return { resume, hero: resume ?? episodes.find((e) => !e.watched && e.available) }
}
/** "S1:E3", or the release's own label when the episode has no number. */
const epShort = (e) => (e.season != null && e.episode != null ? `S${e.season}:E${e.episode}` : epName(e.label))
/** A release label the way the app says it everywhere a person reads it: S01E05 is "S1:E5", S01E05E06 "S1:E5–6". Anything else
    (a date-named episode, a special) is left as it is. The raw label stays the key in data attributes and API calls. */
function epName(label) {
  return String(label ?? '').replace(/^S(\d+)E(\d+)(?:-?E(\d+))?$/i, (_, s, e, e2) => `S${+s}:E${+e}${e2 ? '–' + +e2 : ''}`)
}
const playHref = (id, e) => `#/play/${id}/${e.season ?? 'x'}/${encodeURIComponent(e.label)}`
/** Minutes left in a part-watched episode, or 0 when it has not been started (or is done). */
const minsLeft = (e) => (e.position > 30 && !e.watched && e.duration ? Math.max(1, Math.ceil((e.duration - e.position) / 60)) : 0)

async function seriesView(id) {
  // Straight from the player, its last position may still be on its way: give it a moment to land (see saveProgress).
  // Not when drawing the page from its last visit: nothing is asked of the server then.
  if (!fromCache) await progressSettled(3000)
  const kept = fromCache
  const { series, episodes, leavesAt, current: told, filling } = await api('/api/series/' + id)
  const current = freshCurrent(id, told)
  const seasons = new Map()
  for (const e of episodes) { const k = e.season ?? 'x'; if (!seasons.has(k)) seasons.set(k, []); seasons.get(k).push(e) }
  // The episode this person is on, as the server worked it out: the one played last, or the one after it once that is
  // finished. Not "the first episode with some progress", which brought back an episode abandoned in its credits weeks
  // ago after the ones that followed it had been watched.
  // The hero never offers something the order rule forbids. A resume is always allowed (that episode was started);
  // otherwise it is the first episode that may be started and has not been watched, so Play Now cannot dead-end.
  const { hero } = nextEpisode(episodes, current)
  const started = episodes.some((e) => e.watched || e.position > 30) // anything already played: Resume (from the episode in progress, else the next unwatched)
  const keys = [...seasons.keys()]
  const wantedN = (list) => list.filter((e) => e.available && !e.watched).length
  const wanted = (list) => wantedN(list) > 0
  // Open on the season the person is in, even when that episode cannot be played right now (its file was cleaned up, say):
  // otherwise the page fell back to the first unwatched episode, which is season 1 of a long show.
  const curKey = current ? (current.season ?? 'x') : null
  let cur = curKey !== null && seasons.has(curKey) ? curKey : hero ? (hero.season ?? 'x') : keys[keys.length - 1]
  const go1 = (e) => go(playHref(id, e))
  const saved = new Set(canDownload ? (await dl.list()).map((m) => m.id) : [])
  return () => {
    
    app.innerHTML = `<section class="s-hero${isTv || isCar ? '' : ' has-back'}"><div class="bd" id="sbd"></div>${isTv || isCar ? '' : `<button class="icon-btn s-back" id="sback" aria-label="Back" title="Back">${I.back}</button>`}<div class="s-in pad">${art(series.poster, series.name)}
      <div class="s-meta"><h1 class="rise">${esc(series.name)}</h1>
      <div class="line rise" style="--i:1"><span class="chip" id="rchip" title="${series.source === 'imdb' ? 'From IMDb' : series.source === 'tmdb' ? 'From TMDB' : 'No rating known'}">${esc(series.rating || 'Unrated')}</span><span class="facts"><span class="fl">${[
        series.score ? `<span title="${esc(SCORE_NAME[series.scoreSource] ?? 'IMDb')} rating"><span class="star">★ ${esc(series.score.toFixed(1))}</span> ${esc(SCORE_NAME[series.scoreSource] ?? 'IMDb')}</span>` : '',
        series.year ? String(series.year) : '', `${episodes.length} episode${episodes.length === 1 ? '' : 's'}`, keys.length > 1 ? `${keys.length} seasons` : '',
        ...series.genres.slice(0, 3).map(esc),
      ].filter(Boolean).map((f) => `<span>${f}</span>`).join('')}</span></span>${leavesAt ? `<span class="chip" title="Others have finished it; it is removed from the server unless you press play">Leaving in ${Math.max(1, Math.ceil((leavesAt - Date.now() / 1000) / 86400))} day${Math.ceil((leavesAt - Date.now() / 1000) / 86400) <= 1 ? '' : 's'}</span>` : ''}
        </div>
      <div class="s-acts rise" style="--i:2">
        ${hero ? `<button class="btn primary" id="hp">${I.play} ${started ? 'Resume' : 'Play'} ${esc(epShort(hero))}${minsLeft(hero) ? `<span class="btn-sub">${minsLeft(hero)} min left</span>` : ''}</button>` : `<span class="dim">Nothing is available to play right now.</span>`}
        ${me.is_admin && episodes.some((e) => e.available) ? `<button class="btn" id="sdl" title="Have Flix download this show so every episode starts instantly">${I.dl} <span>Download</span></button>` : ''}
        <span class="thumbs" role="group" aria-label="Rate this show"><button class="btn icon-thumb" id="tu" aria-label="Thumbs up" title="I like this" aria-pressed="${series.vote === 1}">${I.up}</button><button class="btn icon-thumb" id="td" aria-label="Thumbs down" title="Not for me" aria-pressed="${series.vote === -1}">${I.down}</button></span>
        </div></div></div></section>
      <div class="pad">${series.overview ? `<p class="summary">${esc(series.overview)}</p>` : ''}
      <div class="eps-head"><h2 class="sec">Episodes</h2><span class="hdl-btns"><span class="eps-sum" id="epsum"></span></span></div><div class="pills" role="tablist" aria-label="Seasons">${keys.map((k) => { const list = seasons.get(k), seen = list.every((e) => e.watched || !e.available) && list.some((e) => e.watched), here = curKey !== null && k === curKey && !seen; return `<button class="pill" role="tab" data-k="${k}" aria-selected="${k === cur}"${seen ? ' title="Watched"' : here ? ' title="You are watching this season"' : ''}>${k === 'x' ? 'Episodes' : 'Season ' + k}${seen ? '<span class="pill-ck" aria-label="watched"> ✓</span>' : here ? '<i class="pill-dot" aria-hidden="true"></i>' : ''}</button>` }).join('')}</div><div class="eps" id="eps"></div>
      ${series.trailerId || series.cast.length ? `<div class="s-extra${series.trailerId && series.cast.length ? ' two' : ''}">${series.trailerId ? `<section><h2 class="sec">Trailer</h2><div class="trailer" id="tr"><button class="tr-play" id="trb" aria-label="Play trailer on YouTube">${series.trailerThumb ? `<img class="tr-thumb fade" decoding="async" src="${esc(series.trailerThumb)}" alt="" onload="this.classList.add('in')" onerror="this.remove()">` : ''}${I.play}<span>Watch trailer</span></button></div></section>` : ''}
      ${series.cast.length ? `<section><h2 class="sec">Cast</h2><div class="cast">${series.cast.map((c) => `<div class="actor"${isTv ? ' tabindex="0"' : ''}><span class="ph" style="--h:${hue(c.name)}">${esc(c.name[0])}${c.photo ? `<img class="fade" loading="lazy" decoding="async" src="${esc(c.photo)}" alt="" onload="this.classList.add('in')" onerror="this.remove()">` : ''}</span><b>${esc(c.name)}</b><small>${esc(c.role)}</small></div>`).join('')}</div></section>` : ''}</div>` : ''}</div>`
    // On screen, because a home-screen app on a phone has no browser Back, and a desktop's is far from the page. Back where
    // the person came from in Flix, or Home when the show was opened straight from a link.
    const sback = $('#sback'); if (sback) sback.onclick = () => { if (cameFrom && cameFrom !== location.hash && !/^#\/(off)?play\//.test(cameFrom)) history.back(); else go('#/') }
    backdrop($('#sbd'), `/api/art/${id}/banner`, `/api/art/${id}/poster`, series.trailerThumb, series.name)
    // One button per episode, and it moves along as the episode does, so nothing needs explaining:
    //   not on Flix yet  ->  an arrow: tap it and Flix downloads the episode (the ring fills as it arrives)
    //   on Flix          ->  on a phone, a phone with an arrow: tap it to save the episode to the device (the ring fills again)
    //                        anywhere else (a TV, which keeps nothing), a quiet tick: it is ready
    //   on the device    ->  a phone with a tick
    // Saving to the device only appears once the episode is on Flix, because that is the order it happens in.
    const key = (e) => `${e.season ?? 'x'}|${e.label}`
    const serverGoing = new Set()                       // episodes this page has just asked Flix to download
    const goingOf = (e) => !e.onServer && (e.fileProgress > 0 || serverGoing.has(key(e)))
    const canSave = (e) => canDownload && e?.available && e.onServer && !(e.isPack && e.episode === null)
    // The ring fills as the episode is saved; tapping it once arms a stop, a second tap cancels.
    const ring = (a) => `<svg class="dl-ring" viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="15.5" pathLength="100"/><circle class="on" cx="18" cy="18" r="15.5" pathLength="100" style="stroke-dasharray:${Math.max(3, Math.round(a.pct * 100))} 100"/></svg>`
    const dlButton = (e) => {
      if (!e?.available) return ''
      const did = dl.idOf(id, e.season, e.label), a = canDownload ? dl.active.get(did) : null
      if (a?.error) return `<span class="dlb err" role="button" tabindex="0" title="${esc(a.text)} Tap to try again." aria-label="${esc(a.text)} Try again">${I.phoneDl}<span class="dlt">${esc(a.text)}</span></span>`
      if (a) return `<span class="dlb busy${armed.has(did) ? ' armed' : ''}" role="button" tabindex="0" title="${armed.has(did) ? 'Tap again to cancel' : esc(a.text)}" aria-label="${esc(a.text)}. ${armed.has(did) ? 'Press again to cancel' : 'Press to cancel'}">${ring(a)}${I.stop}<span class="dlt">${armed.has(did) ? 'Cancel?' : Math.round(a.pct * 100) + '%'}</span></span>`
      if (canDownload && saved.has(did)) return `<span class="dlb done" role="button" tabindex="0" title="Saved on this device. Open Saved on this device" aria-label="Saved on this device. Open Saved on this device">${I.saved}<span class="dlt">On this device</span></span>`
      if (!e.onServer) {
        if (goingOf(e)) { const pc = Math.round(Math.max(0.01, Math.min(0.99, e.fileProgress ?? 0)) * 100); return `<span class="dlb srv busy" role="button" tabindex="0" title="Downloading to Flix, ${pc}%" aria-label="Downloading to Flix, ${pc} percent">${ring({ pct: Math.max(0.03, e.fileProgress ?? 0) })}${I.dl}<span class="dlt">${pc}%</span></span>` }
        return `<span class="dlb srv" role="button" tabindex="0" title="Download to Flix" aria-label="Download ${esc(epName(e.label))} to Flix">${I.dl}</span>`
      }
      if (canSave(e)) return `<span class="dlb" role="button" tabindex="0" title="Save to this device to watch offline" aria-label="Save to this device to watch offline">${I.phoneDl}</span>`
      // On Flix and nothing to do: the line under the title already says "Ready on Flix". A green tick of its own here sat
      // beside (or in place of) the Watched tick, so every episode on the server looked watched.
      return ''
    }
    // Tap a download in progress once and it asks; tap again within four seconds and it is cancelled.
    const armed = new Set()
    const dlTap = (e) => {
      const did = dl.idOf(id, e.season, e.label), a = canDownload ? dl.active.get(did) : null
      if (canDownload && saved.has(did)) return go('#/downloads')
      if (a && !a.error) {
        if (armed.has(did)) { armed.delete(did); dl.cancel(did); return }
        armed.add(did); paintDl()
        setTimeout(() => { if (armed.delete(did) && alive) paintDl() }, 4000)
        return
      }
      if (!e.onServer) return goingOf(e) ? flashNote(`${e.label} is downloading to Flix`) : startServer(e)
      if (canSave(e)) saveEp(e)
    }
    // Ask Flix to download one episode. It is only downloaded: nothing plays, no loading screen (that is what tapping the episode does).
    const startServer = async (e) => {
      serverGoing.add(key(e)); paintDl()
      try {
        await api(`/api/series/${id}/download-all`, { season: e.season ?? null, label: e.label })
        flashNote(`Downloading ${epName(e.label)} to Flix`)
        pollServer()
      } catch (err) { serverGoing.delete(key(e)); paintDl(); flashNote(err.message) }
    }
    // While anything is arriving, read the show again every few seconds so each ring keeps filling, and stop when nothing is.
    let pollT = null
    const refreshEps = async () => {
      try {
        const d = await api('/api/series/' + id)
        for (const x of d.episodes) { const mine = episodes.find((m) => m.season === x.season && m.label === x.label); if (mine) { mine.onServer = x.onServer; mine.fileProgress = x.fileProgress; if (x.onServer) serverGoing.delete(key(mine)) } }
      } catch { /* the next tick tries again */ }
      if (alive) { paintDl(); paintSum() }
    }
    // Each tick asks only how far this show's arriving files have got (/api/series/:id/progress, a few hundred bytes) and
    // moves the rings where they stand. The whole show is read again (refreshEps) only when the answer says something changed
    // in kind: a file finished (the count of those here moved), one that was arriving is no longer (stopped, removed), or the
    // list of episodes itself is not the one on the page. A server without that answer is read in full, as before.
    let progressApi = true
    const refreshProgress = async () => {
      if (!progressApi) return refreshEps()
      let d
      try { d = await apiFetch(`/api/series/${id}/progress`) } catch (err) {
        if (err?.status === 404) { progressApi = false; return refreshEps() } // a server from before it (or the show has gone): the whole show says which
        return // the next tick tries again
      }
      if (!alive) return
      if (!Array.isArray(d?.files)) { progressApi = false; return refreshEps() }
      const at = new Map(d.files.map((f) => [`${f.season ?? 'x'}|${f.label}`, f]))
      const changed = d.episodes !== episodes.length || d.done !== episodes.filter((e) => e.onServer).length
        || episodes.some((e) => !e.onServer && e.fileProgress > 0 && !at.has(key(e)))
      if (changed) return refreshEps()
      for (const e of episodes) { const f = at.get(key(e)); if (f && !e.onServer && typeof f.progress === 'number') e.fileProgress = f.progress }
      paintDl(); paintSum()
    }
    // Every 4 seconds while the rings are moving. Nothing is asked while the page is hidden (another app, a locked phone),
    // and when a tick brings no change (a pack with no peers can sit still for hours) the next one waits longer, up to a
    // minute, back to 4 seconds as soon as anything moves.
    // One chain only: pollT is the next look, pollBusy one that is out.
    let pollGap = 4000, pollWas = '', pollBusy = false
    const pollState = () => episodes.filter((e) => goingOf(e) || serverGoing.has(key(e))).map((e) => `${key(e)}:${e.onServer ? 1 : e.fileProgress ?? 0}`).join()
    const pollNext = (ms) => { clearTimeout(pollT); pollT = setTimeout(pollTick, ms) }
    const pollTick = async () => {
      pollT = null
      if (!alive || pollBusy) return
      if (document.hidden) return // picked up again by onVisible
      pollBusy = true
      try { await refreshProgress() } finally { pollBusy = false }
      if (!alive || !episodes.some(goingOf)) return
      const now = pollState()
      pollGap = now === pollWas ? Math.min(60_000, pollGap * 2) : 4000
      pollWas = now
      pollNext(pollGap)
    }
    const pollServer = () => {
      if (pollBusy) { pollGap = 4000; return } // the look that is out schedules the next one
      if (pollT && pollGap <= 4000) return
      pollGap = 4000; pollWas = pollState() // something new was asked for: look again soon
      pollNext(pollGap)
    }
    const onVisible = () => { if (!document.hidden && alive && !pollT && !pollBusy && episodes.some(goingOf)) { pollGap = 4000; pollNext(0) } }
    document.addEventListener('visibilitychange', onVisible)
    const saveEp = (e) => dl.start({ seriesId: +id, season: e.season, label: e.label, title: e.title, seriesName: series.name },
      () => api('/api/watch', { seriesId: +id, season: e.season ?? null, label: e.label }))
    const paint = () => {
      $('#eps').innerHTML = (seasons.get(cur) ?? []).map((e, i) => `<button class="ep rise" style="--i:${Math.min(i, 14)}" data-i="${i}" ${e.available ? '' : 'disabled'}>
        <span class="thumb">${e.still ? `<img class="fade" loading="lazy" decoding="async" src="${esc(e.still)}" alt="" onload="this.classList.add('in')" onerror="this.remove()">` : ''}<span class="play">${I.play}</span>${e.position > 30 && !e.watched ? `<span class="bar"><b style="width:${pct(e.position, e.duration)}%"></b></span>` : ''}</span>
        <span class="etxt"><span class="en">${e.title ? `${e.episode ?? ''}${e.episode !== null ? '. ' : ''}${esc(e.title)}` : esc(epName(e.label))}</span>
          <span class="es">${((rest) => (e.title ? `<span class="elab">${esc(epShort(e))}${rest ? ' · ' : ''}</span>` : '') + rest)([minsLeft(e) ? `<b class="eleft">${minsLeft(e)} min left</b>` : e.runtime ? e.runtime + ' min' : '', stateChip(e, serverGoing.has(key(e)))].filter(Boolean).join(' · '))}</span>
          ${e.overview ? `<span class="eo">${esc(e.overview)}</span>` : ''}</span>
        <span class="eside">${e.available ? '' : `<span class="lock" aria-label="Not available yet" title="Not available yet">${I.lock}</span>`}${e.watched ? `<span class="tick">${I.check} Watched</span>` : ''}${dlButton(e)}</span></button>`).join('')
      $('#eps').querySelectorAll('.ep').forEach((b) => b.onclick = () => {
        const e = seasons.get(cur)[+b.dataset.i]
        go1(e)
      })
    }
    // The per-episode download buttons act through one listener, so they can be swapped in place without redrawing the list.
    const dlAct = (ev) => {
      const b = ev.target.closest?.('.dlb'); if (!b) return
      if (ev.type === 'keydown' && ev.key !== 'Enter' && ev.key !== ' ') return
      ev.stopPropagation(); ev.preventDefault()
      dlTap(seasons.get(cur)[+b.closest('.ep').dataset.i])
    }
    $('#eps').addEventListener('click', dlAct, true); $('#eps').addEventListener('keydown', dlAct, true)
    // Progress ticks arrive many times a second. Only the download buttons and the season button change, so the list itself
    // (thumbnails, entrance animation, scroll position) is left alone.
    const paintDl = () => {
      $('#eps').querySelectorAll('.ep').forEach((b) => {
        const side = b.querySelector('.eside'), e = seasons.get(cur)?.[+b.dataset.i]
        if (!side || !e) return
        const old = side.querySelector('.dlb'), t = document.createElement('template')
        t.innerHTML = dlButton(e)
        const next = t.content.firstElementChild
        // Pressing OK on the button changes it at once (arrow -> ring, ring -> "Cancel?", and on to done or an error). Swapping
        // in a new element took a remote's highlight with the old one, so the next arrow press started from the middle of
        // the screen: the button is updated where it stands instead, and if it goes, the highlight moves to its episode.
        if (old && next) {
          if (old.className !== next.className) old.className = next.className
          for (const a of ['title', 'aria-label']) if (old.getAttribute(a) !== next.getAttribute(a)) old.setAttribute(a, next.getAttribute(a) ?? '')
          if (old.innerHTML !== next.innerHTML) old.innerHTML = next.innerHTML
        }
        else if (old) { const had = old === document.activeElement; old.remove(); if (had) b.focus({ preventScroll: true }) }
        else if (next) side.appendChild(next)
        // The status words under the title follow along (Starting… -> Downloading 42% -> Ready on Flix).
        const est = b.querySelector('.est')
        if (est) { const tt = document.createElement('template'); tt.innerHTML = stateChip(e, serverGoing.has(key(e))); const nx = tt.content.firstElementChild; if (nx) { if (est.className !== nx.className) est.className = nx.className; if (est.textContent !== nx.textContent) est.textContent = nx.textContent } }
      })
    }
    paint()
    // What is already on Flix for the season on screen, and the one Download button: it opens the same sheet as everywhere else, with
    // this season ticked. (This is the server's disk, so it is on a television too; saving to the device is the phone icon on an episode.)
    const paintSum = () => {
      const list = seasons.get(cur) ?? [], ready = list.filter((e) => e.onServer).length
      const pack = list.some((e) => e.available && !e.onServer && epState(e) === 'Part of the full season download')
      const el = $('#epsum'); if (el) el.textContent = list.length ? `${ready} of ${list.length} ready on Flix${pack ? ' · downloads as a whole season' : ''}` : ''
    }
    const openSheet = async (season) => {
      const r = await downloadSheet({ seriesId: +id, name: series.name, season })
      if (!r) return
      flashNote(`Downloading ${series.name}. Each episode shows its own progress.`)
      for (const e of episodes) if (e.available && !e.watched && !e.onServer && (r.all || r.keys.includes(e.season ?? 'x'))) serverGoing.add(key(e))
      paintDl(); pollServer(); refreshEps()
    }
    const sdl = $('#sdl'); if (sdl) sdl.onclick = () => openSheet(undefined)
    paintSum()
    // Only a finished save changes what is on the device; a progress tick just moves its ring.
    const onDl = async (ev) => { if (ev?.detail?.done === true) for (const m of await dl.list()) saved.add(m.id); if (alive) paintDl() }
    let alive = true
    addEventListener('flix-dl', onDl)
    cleanup = () => { alive = false; clearTimeout(pollT); pollT = null; removeEventListener('flix-dl', onDl); document.removeEventListener('visibilitychange', onVisible) }
    // The server drew this before its lookups were done (episode titles and pictures, the trailer, the cast: `filling`),
    // rather than holding the page for them. Ask once more, waiting for them this time, and redraw the page where it stands.
    const fillIn = async () => {
      const token = navToken, here = location.hash
      let d
      try { d = await apiFetch(`/api/series/${id}?wait=1`) } catch { return }
      if (!alive || token !== navToken || location.hash !== here) return
      const was = pageCache.get(cacheKey('/api/series/' + id))
      if (!keepPage('/api/series/' + id, d)) return
      try { const { filling: _, ...w } = JSON.parse(was ?? 'null') ?? {}; if (JSON.stringify(w) === JSON.stringify(d)) return } catch { /* draw it */ } // the lookups found nothing new
      let render
      try { render = await keptView(() => seriesView(id)) } catch { return }
      if (alive && token === navToken && location.hash === here) quietRedraw(render)
    }
    if (filling && !kept) fillIn()
    if (episodes.some(goingOf)) pollServer() // something is already arriving: keep its ring filling
    app.querySelectorAll('.pill').forEach((p) => p.onclick = () => {
      cur = p.dataset.k === 'x' ? 'x' : +p.dataset.k
      app.querySelectorAll('.pill').forEach((x) => x.setAttribute('aria-selected', String(x === p)))
      paint(); paintSum()
    })
    const hp = $('#hp'); if (hp) hp.onclick = () => go1(hero)
    // A remote has nothing to point at on a page that has just drawn, so Play (else Download) is already highlighted: one
    // press of OK starts the show, and the first arrow press moves from somewhere real rather than from a guess.
    if (isTv && !document.activeElement?.closest?.('#app, main')) (hp || $('#sdl'))?.focus({ preventScroll: true })
    const tu = $('#tu'), td = $('#td')
    const vote = async (b, v) => {
      const next = b.getAttribute('aria-pressed') === 'true' ? 0 : v // tapping the same thumb again takes it back
      try { await api('/api/vote', { seriesId: +id, vote: next }); tu.setAttribute('aria-pressed', String(next === 1)); td.setAttribute('aria-pressed', String(next === -1)) } catch (e) { flashNote(e.message) }
    }
    if (tu) tu.onclick = () => vote(tu, 1)
    if (td) td.onclick = () => vote(td, -1)
    const ids = series.trailerIds?.length ? series.trailerIds : series.trailerId ? [series.trailerId] : []
    const loadTrailer = async () => {
      const tr = $('#tr'); if (!tr || tr.querySelector('iframe') || tr.dataset.busy) return
      tr.dataset.busy = '1'
      // Loaded only on tap, so Flix never contacts YouTube until someone asks for the trailer.
      const search = `https://www.youtube.com/results?search_query=${encodeURIComponent(series.name + ' official trailer')}`
      const giveUp = () => { tr.innerHTML = `<div class="tr-fail">This trailer can’t be played here. <a class="inl" href="${search}" target="_blank" rel="noopener noreferrer">Find it on YouTube</a></div>` }
      try {
        await ytApi()
        tr.innerHTML = '<div id="ytp"></div>'
        let n = 0, player
        // 1080p is a request, not an order: YouTube lowers it when the connection or the video can't do it.
        const hd = () => { try { player.setPlaybackQuality('hd1080') } catch { /* not offered */ } }
        const next = () => { if (++n < ids.length) player.loadVideoById({ videoId: ids[n], suggestedQuality: 'hd1080' }); else giveUp() } // private, removed or not embeddable: the next link
        player = new YT.Player('ytp', { videoId: ids[0], host: 'https://www.youtube-nocookie.com',
          playerVars: { ...ytIdentity(), autoplay: 1, rel: 0, playsinline: 1, vq: 'hd1080' },
          events: { onReady: hd, onStateChange: (e) => { if (e.data === 1) hd() }, onError: next } })
      } catch { // YouTube's player script is blocked: a plain embed of the first link
        tr.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(ids[0])}?autoplay=1&rel=0&playsinline=1&vq=hd1080" title="${esc(series.name)} trailer" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`
      }
    }
    const trb = $('#trb'); if (trb) trb.onclick = loadTrailer
  }
}

/** Per-device preferences (volume, subtitle and audio language). Quietly does nothing when storage is blocked. */
const store = {
  get(k, d) { try { const v = localStorage.getItem('flix.' + k); return v === null ? d : JSON.parse(v) } catch { return d } },
  set(k, v) { try { localStorage.setItem('flix.' + k, JSON.stringify(v)) } catch { /* private mode */ } },
}

/** How big captions are drawn: small, medium (the default) or large. Each person picks it for each kind of screen -- what
    they choose on the TV stays the TV's, wherever they sign in on one, and a phone keeps its own -- and it is kept on
    their account (me.prefs, 'cueSize.<platform>'). One attribute on the page, which every way captions are drawn (the
    browser's own, the TV app's layer, the car's) reads in style.css. */
const CUE_SIZES = [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']]
const PLATFORM = isTv ? 'tv' : isCar ? 'car' : matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches ? 'phone' : 'computer'
const cueKey = 'cueSize.' + PLATFORM
const cueSize = () => { const v = me?.prefs?.[cueKey]; return CUE_SIZES.some(([k]) => k === v) ? v : 'm' }
function applyCueSize() { document.documentElement.dataset.cue = cueSize() }

/** A short line that says why something did not happen, in place, and goes away by itself. One at a time. */
let noteTimer
function flashNote(text) {
  if (!text) return
  document.querySelector('.note-flash')?.remove()
  const el = document.createElement('div')
  el.className = 'note-flash'
  el.setAttribute('role', 'status')
  el.textContent = text
  ;(document.fullscreenElement || document.body).appendChild(el) // over a fullscreen player too, or nobody sees it
  clearTimeout(noteTimer)
  noteTimer = setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 400) }, 2400)
}

/* ---------- "ready to watch" ----------
 * An episode left downloading for the first time -- the viewer picked something else to watch meanwhile, or simply went
 * back -- is watched for here, app-wide, and when its file is whole a card says so wherever they are, with a Play button.
 * Kept for this visit (and a reload of it), never on the server: the download itself carries on either way. */
const READY_KEY = 'flix.readyWatch'
let readyList = []
try { readyList = JSON.parse(sessionStorage.getItem(READY_KEY) || '[]') } catch { readyList = [] }
const saveReady = () => { try { sessionStorage.setItem(READY_KEY, JSON.stringify(readyList)) } catch { /* private window */ } }
let readyT = 0, readyTicking = false
/** Watch for an episode's file to finish: { torrentId, fileIndex, seriesId, season, label, series }. */
function readyWatch(x) {
  if (!x?.torrentId || readyList.some((r) => r.torrentId === x.torrentId && r.fileIndex === x.fileIndex)) return
  readyList.push({ ...x, at: Date.now() }); saveReady()
  // One chain of checks at a time: a watch added while a check is out is picked up when it reschedules. A second chain
  // could find the same file ready too and show the card twice (on a TV, grabbing the highlight back).
  if (!readyT && !readyTicking) readyT = setTimeout(readyTick, 10_000)
}
async function readyTick() {
  readyT = 0
  if (readyTicking) return
  readyTicking = true
  try { await readyCheck() } finally { readyTicking = false }
  clearTimeout(readyT); readyT = 0
  if (readyList.length) readyT = setTimeout(readyTick, 15_000)
}
async function readyCheck() {
  for (const r of [...readyList]) {
    // Given up on after six hours: a download that long is not one anybody is waiting at the screen for.
    if (Date.now() - r.at > 6 * 3600_000) { readyList = readyList.filter((y) => y !== r); continue }
    const st = await api(`/api/stream/${r.torrentId}/${r.fileIndex}/status`).catch(() => null)
    if (!st || st.error || !((Number(st.fileProgress) || 0) >= 0.999)) continue
    readyList = readyList.filter((y) => y !== r)
    // Already back on that very episode: nothing to say.
    if (location.hash === playHref(r.seriesId, r)) continue
    readyCard(r)
  }
  saveReady()
}
if (readyList.length) readyT = setTimeout(readyTick, 5000)
/** The card: the show's poster, "Ready to watch", which episode, and Play. It goes by itself after 15 seconds. */
function readyCard(r) {
  document.querySelector('.ready-card')?.remove()
  const el = document.createElement('div')
  el.className = 'ready-card'; el.setAttribute('role', 'status')
  el.innerHTML = `<img alt="" src="/api/art/${r.seriesId}/poster"><div class="rc-t"><small>Ready to watch</small><b>${esc(r.series || 'Your episode')}</b><span>${esc(epShort(r))}</span></div>
    <button class="btn primary rc-play" type="button">${I.play} Play</button><button class="rc-x" type="button" aria-label="Dismiss">×</button>`
  const host = document.fullscreenElement || document.body
  host.appendChild(el)
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('on')))
  const was = document.activeElement
  $('img', el).onerror = function () { this.style.visibility = 'hidden' }
  const gone = () => {
    clearTimeout(t); el.classList.remove('on'); setTimeout(() => el.remove(), 350)
    // The remote's highlight goes back where it was (the player, mid-episode) rather than nowhere.
    if (el.contains(document.activeElement) && was?.isConnected) was.focus({ preventScroll: true })
  }
  const t = setTimeout(gone, 15_000)
  $('.rc-play', el).onclick = () => { gone(); location.hash = playHref(r.seriesId, r) }
  $('.rc-x', el).onclick = gone
  // On a TV the remote needs somewhere to be: the Play button, even mid-episode (OK plays the new one; Back or waiting
  // fifteen seconds leaves the episode as it was).
  if (isTv) $('.rc-play', el).focus({ preventScroll: true })
  el.addEventListener('keydown', (e) => { if (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') { e.preventDefault(); e.stopPropagation(); gone() } })
}

/* ---------- admin ---------- */
const PRESETS = { Kids: ['TV-Y', 'TV-Y7', 'TV-G'], Teens: ['TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14'], Everything: null }
const RATING_HELP = { 'TV-Y': 'All children', 'TV-Y7': 'Ages 7+', 'TV-G': 'General audience', 'TV-PG': 'Parental guidance', 'TV-14': 'Ages 14+', 'TV-MA': 'Mature, 17+', Unrated: 'No rating known' }

function ratingPills(all, on, attrs = '') {
  return `<div class="rpills" ${attrs}>${all.map((r) => `<button type="button" class="rpill" data-r="${esc(r)}" aria-pressed="${on.includes(r)}" title="${esc(RATING_HELP[r] || '')}">${esc(r)}</button>`).join('')}</div>`
}

// In the order the sections sit on the page, so the tab row reads the same way the page scrolls.
const SETTINGS_PILLS = [['torrents', 'Torrents'], ['family', 'Family'], ['btn', 'BTN'], ['ratings', 'OMDb'], ['tmdb', 'TMDB'], ['tvmaze', 'TVmaze'], ['playback', 'Playback'], ['qb', 'qBittorrent'], ['subs', 'Subtitles']]
const LEGACY_SECTION = { '': 'torrents', family: 'family', settings: 'btn' } // the old #/admin, #/admin/family and #/admin/settings addresses

/** One page for everything an admin manages: sections stacked under a row of pills that stays put while the page scrolls. */
/** Where this server answers, so the address for a TV is on the page rather than in someone's head: the home-network
 *  address (works without Tailscale) and the tailnet one (real certificate). The one you are reading this on is left out. */
function addressHint() {
  const a = myState?.addresses ?? {}
  const parts = []
  if (a.lan && a.lan !== location.origin) parts.push(`<b>${esc(a.lan)}</b> on the home network`)
  if (a.tailnet && a.tailnet !== location.origin) parts.push(`<b>${esc(a.tailnet)}</b> over Tailscale`)
  if (!parts.length) return ''
  return `<p class="dim sm" style="margin:8px 0 0;max-width:70ch">Flix answers at ${parts.join(' &middot; ')}. A TV that cannot install Tailscale uses the home-network address.</p>`
}

/**
 * Search on a television. A search box means the system keyboard, raised the moment the highlight lands on the field -- which it
 * did just by pressing Up from the first row -- and then a remote typing one letter at a time into it. Here the keyboard is on the
 * page: letters in rows you walk across with the arrow keys, a press of OK types one and the highlight stays put so the next
 * is one press away, and the shows that match appear underneath as you type. Down from the keys goes to the results.
 * A real keyboard (a TV with a keyboard remote) types into it as well.
 */
/**
 * Every show in one Discover genre, as a grid that loads the next page as it is scrolled to (or as a remote moves down to
 * it), and says how far it has got: "Showing 60 of 340". A row on Home holds only the genre's first 30; this is the rest.
 * The "Show more" button under the grid is the same thing for anything that never reports the scroll (and for a remote,
 * which can land on it); it goes away once everything is there.
 */
async function genreView(genre) {
  const ask = (page) => api(`/api/discover?genre=${encodeURIComponent(genre)}&page=${page}`)
  const first = await ask(0)
  return () => {
    let shown = first.series.length, page = 0, busy = false
    const total = first.total
    app.innerHTML = `<div class="pad page-top genre-page">
      <div class="genre-head">${isTv || isCar ? '' : `<button class="icon-btn" id="gback" aria-label="Back" title="Back">${I.back}</button>`}
        <div><h1 class="genre-title">${esc(genre)}</h1><p class="dim genre-count" id="gcount" aria-live="polite"></p></div></div>
      ${total ? `<div class="grid" id="gg">${first.series.map(tile).join('')}</div>` : `<div class="empty fill">Nothing in ${esc(genre)} right now.<div class="empty-acts"><a class="btn" href="#/">Back to Home</a></div></div>`}
      <div class="genre-more"><button class="btn" id="gmore" hidden>Show more</button></div></div>`
    const count = $('#gcount'), more = $('#gmore'), grid = $('#gg')
    const paint = () => {
      count.textContent = !total ? '' : shown >= total ? `${total} show${total === 1 ? '' : 's'}` : `Showing ${shown} of ${total}`
      more.hidden = shown >= total
    }
    const next = async () => {
      if (busy || shown >= total) return
      busy = true; more.disabled = true
      try {
        const d = await ask(page + 1)
        if (!grid.isConnected) return
        page++
        // Tiles already on the page are never drawn twice, in case the order moved between one page and the next.
        const have = new Set([...grid.querySelectorAll('.tile')].map((t) => t.getAttribute('href')))
        const fresh = d.series.filter((x) => !have.has(`#/series/${x.id}`))
        grid.insertAdjacentHTML('beforeend', fresh.map((x, i) => tile(x, i)).join(''))
        shown += fresh.length
        if (!d.series.length) shown = total // the list got shorter while reading it: nothing more to fetch
      } catch (e) { flashNote(e.message) } finally { busy = false; more.disabled = false; paint() }
    }
    more.onclick = next
    const gb = $('#gback'); if (gb) gb.onclick = () => { if (cameFrom && cameFrom !== location.hash && !/^#\/(off)?play\//.test(cameFrom)) history.back(); else go('#/') }
    // Start on the next page a screen before the end of this one, so scrolling never meets a blank.
    const io = 'IntersectionObserver' in window ? new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) next() }, { rootMargin: '0px 0px 100% 0px' }) : null
    io?.observe($('.genre-more'))
    const prev = cleanup
    cleanup = () => { prev?.(); io?.disconnect() }
    paint()
    if (isTv) grid?.querySelector('.tile')?.focus({ preventScroll: true })
  }
}

function searchTvView() {
  return () => {
    // Laid out the way a TV streaming app's search is: the query and a compact keyboard down the left quarter of the screen,
    // the shows that match filling the rest, so every letter typed shows its answer beside the key that typed it.
    const keys = [...'abcdefghijklmnopqrstuvwxyz1234567890']
    const key = (c) => `<button type="button" class="key" data-k="${c}" aria-label="${c}">${c.toUpperCase()}</button>`
    let saved = ''; try { saved = sessionStorage.getItem('flix.tvq') || '' } catch { /* no storage */ }
    app.innerHTML = `<div class="tvs pad page-top">
      <aside class="tvs-side" data-navzone="kb">
        <div class="tvs-q" aria-live="polite"><span class="tvs-icon" aria-hidden="true">${I.search}</span><span id="tvst"></span><i class="tvs-caret" aria-hidden="true"></i><span class="dim" id="tvsph">Search</span></div>
        <div class="tvs-kb" role="group" aria-label="Keyboard">
          <div class="tvs-ops"><button type="button" class="key wide" data-k=" " aria-label="Space">Space</button><button type="button" class="key wide" data-act="del" aria-label="Delete">${I.back}<span>Delete</span></button></div>
          <div class="tvs-keys">${keys.map(key).join('')}</div>
          <div class="tvs-ops"><button type="button" class="key wide" data-act="clear">Clear</button></div>
        </div>
      </aside>
      <section class="tvs-main" data-navzone="res"><h2 class="sec" id="tvsh"></h2><div class="grid tvs-grid" id="tvsg"></div></section></div>`
    let v = saved, n = 0, t1 = 0, t2 = 0, stopper = null
    const txt = $('#tvst'), ph = $('#tvsph'), head = $('#tvsh'), grid = $('#tvsg')
    const paint = (list = [], q) => {
      head.textContent = q ? (list.length ? `${list.length} show${list.length === 1 ? '' : 's'} for “${q}”` : `No shows match “${q}”`) : 'Recently added'
      // The same shows again (BTN's answer adding nothing to what Flix already knew): the grid stays as it is, under the remote.
      const ids = list.map((s) => s.id).join(',')
      if (grid.dataset.ids === ids) return
      // Otherwise the tile that had the highlight keeps it when it is still there, else the one in its place, so a viewer who
      // had moved into the results is not dropped back to the page when BTN's answer arrives.
      const had = grid.contains(document.activeElement) ? document.activeElement.closest('.tile') : null
      const at = had ? [...grid.querySelectorAll('.tile')].indexOf(had) : -1, href = had?.getAttribute('href')
      grid.dataset.ids = ids
      grid.innerHTML = list.map((s, i) => tile(s, i)).join('')
      if (had) {
        const tiles = [...grid.querySelectorAll('.tile')]
        const to = tiles.find((t) => t.getAttribute('href') === href) ?? tiles[Math.min(at, tiles.length - 1)]
        ;(to ?? $('.key[data-k="a"]'))?.focus({ preventScroll: true })
      }
    }
    const run = () => {
      clearTimeout(t1); clearTimeout(t2)
      // A request overtaken by another letter is dropped, not left to finish (and spend BTN's budget) for nothing.
      stopper?.abort(); const stop = (stopper = new AbortController()).signal
      const q = v.trim(), mine = ++n
      try { sessionStorage.setItem('flix.tvq', v) } catch { /* no storage */ }
      txt.textContent = v; ph.hidden = !!v
      // Nothing typed yet: the newest shows, so the right of the screen is never empty. Kept for a few minutes (tvRecent), so
      // opening this screen again or clearing the field does not ask the server for the same list each time.
      if (!q) {
        if (tvRecent && Date.now() - tvRecent.at < TV_RECENT_MS && tvRecent.who === me?.id) { paint(tvRecent.list, ''); return }
        t1 = setTimeout(async () => { const r = await api('/api/series?local=1', null, 'GET', 0, stop).catch(() => null); if (!r) return; tvRecent = { who: me?.id, at: Date.now(), list: r.series.slice(0, 24) }; if (mine === n) paint(tvRecent.list, '') }, 60)
        return
      }
      // What Flix already knows lands almost at once; BTN's wider answer follows once the typing pauses. On a remote every
      // letter is a few presses apart, so that pause is a long one, and BTN is asked only from the third letter: before
      // this nearly every prefix was a BTN search of its own.
      t1 = setTimeout(async () => { const r = await api('/api/series?q=' + encodeURIComponent(q) + '&local=1', null, 'GET', 0, stop).catch(() => null); if (r && mine === n) paint(r.series, q) }, 150)
      if (q.length >= 3) t2 = setTimeout(async () => {
        let r = await api('/api/series?q=' + encodeURIComponent(q), null, 'GET', 0, stop).catch(() => null)
        if (r && mine === n) paint(r.series, q)
        // Shows BTN named that the server is still reading (`checking`): asked again until they are in, or more is typed.
        for (let i = 0; r?.checking > 0 && i < SEARCH_RECHECKS && mine === n; i++) {
          await new Promise((res) => { t2 = setTimeout(res, SEARCH_RECHECK_MS) })
          if (mine !== n) return
          r = await api('/api/series?q=' + encodeURIComponent(q) + '&local=1', null, 'GET', 0, stop).catch(() => null)
          if (r && mine === n) paint(r.series, q)
        }
      }, TV_BTN_PAUSE_MS)
    }
    const set = (x) => { v = x.slice(0, 40); run() }
    app.querySelectorAll('.key').forEach((b) => b.onclick = () => {
      const act = b.dataset.act
      if (act === 'del') set(v.slice(0, -1))
      else if (act === 'clear') set('')
      else set(v + b.dataset.k)
    })
    // A keyboard attached to the TV types too (and Backspace deletes); the remote's own keys are left alone.
    const onKey = (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || /INPUT|TEXTAREA/.test(document.activeElement?.tagName)) return
      if (/^[a-z0-9]$/i.test(e.key)) { e.preventDefault(); set(v + e.key.toLowerCase()) }
      else if (e.key === ' ') { e.preventDefault(); set(v + ' ') }
      else if (e.key === 'Backspace') { e.preventDefault(); set(v.slice(0, -1)) }
    }
    addEventListener('keydown', onKey)
    const prev = cleanup
    cleanup = () => { prev?.(); removeEventListener('keydown', onKey); clearTimeout(t1); clearTimeout(t2); stopper?.abort() }
    run()
    $('.key[data-k="a"]')?.focus({ preventScroll: true }) // a remote starts on the keys
  }
}
/** The TV search screen's "Recently added", and how long it is shown again without asking. */
let tvRecent = null
const TV_RECENT_MS = 5 * 60_000
/** How long the TV search waits after the last letter before asking BTN (letters on a remote are seconds apart). */
const TV_BTN_PAUSE_MS = 1800
/** A search the server is still filling in (`checking`) is asked again this often, this many times at most. */
const SEARCH_RECHECK_MS = 2500, SEARCH_RECHECKS = 8

async function settingsView(section = 'torrents') {
  const [downloads, health, reports, family, conns] = await Promise.all([
    api('/api/admin/downloads'), api('/api/admin/health').catch(() => ({ issues: [] })), api('/api/admin/reports').catch(() => ({ reports: [] })),
    api('/api/admin/users'), api('/api/admin/settings'),
  ])
  downloads.health = health; downloads.reports = reports.reports
  return () => {
    app.innerHTML = `<div class="pad page-top"><h1 class="stitle">Settings</h1>${addressHint()}
      <nav class="snav" aria-label="Settings sections"><div class="pills">${SETTINGS_PILLS.map(([id, l]) => `<a class="pill" href="#/settings/${id}" data-s="${id}">${l}</a>`).join('')}</div></nav>
      <style id="sshow"></style><section class="ssec" id="s-torrents"></section><section class="ssec" id="s-family"></section><section class="ssec" id="s-conn"></section></div>`
    downloadsPanel(downloads, $('#s-torrents')); familyPanel(family, $('#s-family')); settingsPanel(conns, $('#s-conn'))
    // On this page's own box, not on #app, which outlives it: each visit left an observer running a query on every change
    // to every later page (the player's clock included) and kept the old panels in memory.
    const stopQuiet = quietSaves(app.firstElementChild)
    // The frost behind the tabs is only there while they are stuck under the top bar with content passing beneath them.
    // A marker just above the tabs: once it has gone under the top bar, the tabs are stuck. An observer, so nothing is measured while scrolling.
    const snav = $('.snav'), mark = document.createElement('div')
    mark.style.cssText = 'height:1px;margin-bottom:-1px'; snav?.before(mark)
    const io = 'IntersectionObserver' in window && snav ? new IntersectionObserver(([en]) => snav.classList.toggle('stuck', !en.isIntersecting && en.boundingClientRect.top < 80), { rootMargin: '-67px 0px 0px 0px' }) : null
    io?.observe(mark)
    const prevCleanup = cleanup
    cleanup = () => { prevCleanup?.(); io?.disconnect(); stopQuiet() }
    const pills = [...app.querySelectorAll('.snav .pill')]
    /*
     * A tab shows its own section and nothing else: the page used to stack all eight, 5,000 pixels of them, and the tabs only
     * scrolled it. Which section is up is a rule in #sshow rather than `hidden` on the sections, because the connection
     * panels redraw themselves (keepFocus) and a redraw would bring the hidden ones back.
     */
    const CONN = ['btn', 'ratings', 'tmdb', 'tvmaze', 'playback', 'qb', 'subs']
    const show = (id) => {
      const ids = id === 'playback' ? ['playback', 'pace'] : [id]
      $('#sshow').textContent = `#app .ssec { display: none; } ${[...ids, ...(CONN.includes(id) ? ['conn'] : [])].map((x) => `#app #s-${x}`).join(', ')} { display: block; }`
      pills.forEach((p) => p.setAttribute('aria-selected', String(p.dataset.s === id)))
      const on = pills.find((p) => p.dataset.s === id), box = on?.parentElement
      if (on && box) box.scrollTo({ left: on.offsetLeft - (box.clientWidth - on.offsetWidth) / 2, behavior: 'auto' })
    }
    pills.forEach((p) => p.onclick = (e) => { e.preventDefault(); history.replaceState(null, '', '#/settings/' + p.dataset.s); show(p.dataset.s); window.scrollTo({ top: 0, behavior: 'instant' }) })
    show(section)
    if (isTv) (pills.find((p) => p.dataset.s === section) || pills[0])?.focus({ preventScroll: true }) // a remote starts on the section bar
  }
}

/**
 * Save buttons that have nothing to save are plain buttons: a page of eight glowing primaries had nothing to say which one
 * mattered. Typing (or ticking, or choosing) in a form lights its own Save up. Delegated, so a panel that redraws keeps it.
 */
function quietSaves(root) {
  const mark = () => root.querySelectorAll('form button.btn.primary:not([type=button])').forEach((b) => { if (!b.closest('form').dataset.dirty) b.classList.add('idle') })
  mark()
  root.addEventListener('input', (e) => { const f = e.target.closest?.('form'); if (!f) return; f.dataset.dirty = '1'; f.querySelectorAll('button.btn.primary').forEach((b) => b.classList.remove('idle')) })
  root.addEventListener('submit', (e) => { const f = e.target; setTimeout(() => { delete f.dataset.dirty; if (f.isConnected) f.querySelectorAll('button.btn.primary:not([type=button])').forEach((b) => b.classList.add('idle')) }, 800) })
  const mo = new MutationObserver(mark)
  mo.observe(root, { childList: true, subtree: true })
  return () => mo.disconnect()
}

const dur = (sec) => { if (sec == null || sec < 0 || sec >= 8640000) return ''; const mins = Math.round(sec / 60), h = Math.floor(mins / 60), m = mins % 60; return h >= 24 ? Math.floor(h / 24) + 'd ' + (h % 24) + 'h' : h ? h + 'h ' + m + 'm' : Math.max(1, m) + 'm' }
/**
 * What an episode's OWN file is, in the words shown under it. "Ready to watch" is a claim about bytes on disk, so it is
 * only said when qBittorrent reports that file at 1: a release that merely exists -- or a pack that has just started --
 * is downloading, and a file in the pack nobody has asked for is waiting in the pack.
 */
/** Where an episode stands on the Flix server, as a small coloured label: Ready (here, plays at once), a percentage while it arrives,
    or nothing special. Not the phone: whether it is saved on this device is the icon on the right of the row. */
const stateChip = (e, asked = false) => {
  const t = !e.onServer && !(e.fileProgress > 0) && asked && e.available ? 'Starting…' : epState(e)
  const cls = !e.available ? 'off' : e.onServer ? 'ready' : e.fileProgress > 0 || asked ? 'going' : ''
  // A season pack says so once, beside the season's count (see paintSum), not on every one of its episodes.
  if (t === 'Part of the full season download') return ''
  return `<span class="est${cls ? ' ' + cls : ''}">${esc(e.onServer ? 'Ready on Flix' : t === 'Not downloaded yet' ? 'Not on Flix yet' : t)}</span>`
}
const epState = (e) => {
  if (!e.available) return 'Not available right now'
  if (e.onServer) return 'Ready to watch'
  const p = e.fileProgress
  if (p != null && p > 0) return `Downloading ${Math.min(99, Math.max(1, Math.floor(p * 100)))}%`
  if (e.inPack) return 'In the season pack'
  if (e.isPack) return 'Part of the full season download'
  return 'Not downloaded yet'
}
const ago = (t) => { const d = Math.floor(Date.now() / 1000) - t; return d < 3600 ? Math.max(1, Math.round(d / 60)) + ' min ago' : d < 86400 ? Math.round(d / 3600) + ' h ago' : Math.round(d / 86400) + ' d ago' }

/** Twelve months of the space Flix's downloads take: an SVG line with a hover crosshair, and the same numbers as a table. */
function storageChart(el, h) {
  const pts = h.points
  const W = Math.max(300, el.clientWidth || 720), H = 220, L = 46, R = 14, T = 14, B = 26 // drawn at the real width, so text is never stretched
  const max = Math.max(...pts.map((p) => p[1]), 1)
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].map((g) => g * GIB).find((s) => max * 1.08 / s <= 4) ?? 10000 * GIB
  const top = Math.max(step, Math.ceil((max * 1.05) / step) * step)
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0]
  const x = (t) => L + ((t - t0) / (t1 - t0 || 1)) * (W - L - R)
  const y = (b) => T + (1 - b / top) * (H - T - B)
  const unit = (b) => (top >= TIB ? (b / TIB).toFixed(1) + ' TB' : Math.round(b / GIB) + ' GB')
  const line = (list) => list.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`).join('')
  // Before real measuring began the line is an estimate (from when downloads were added and removed): drawn dashed.
  const cut = h.since ? pts.findIndex((p) => p[0] >= h.since) : -1
  const est = cut === -1 ? pts : pts.slice(0, cut + 1), real = cut === -1 ? [] : pts.slice(cut)
  const yTicks = []; for (let v = 0; v <= top + 1; v += step) yTicks.push(v)
  const months = []
  for (let d = new Date(t0 * 1000), m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)); m.getTime() / 1000 < t1; m = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1))) months.push(m)
  const narrow = W < 520
  const fmt = (t) => new Date(t * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
  const first = pts.findIndex((p) => p[1] > 0)
  // An empty year is a flat line across a 220-pixel box: one sentence says it.
  if (first === -1) { el.innerHTML = '<p class="dim sm chart-empty">Nothing has been downloaded in the last 12 months.</p>'; return }
  const summary = first === -1 ? 'Nothing has been downloaded in the last 12 months.' : `Now ${unit(pts[pts.length - 1][1])}; the most was ${unit(max)} over the last 12 months.`
  el.innerHTML = `<div class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Space used by downloads over the last 12 months. ${esc(summary)}">
      ${yTicks.map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text class="ax" x="${L - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${unit(v)}</text>`).join('')}
      ${months.map((m, i) => (narrow && i % 2 ? '' : `<text class="ax" x="${x(m.getTime() / 1000).toFixed(1)}" y="${H - 6}" text-anchor="middle">${m.toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' })}</text>`)).join('')}
      <path class="area" d="${line(pts)}L${x(t1).toFixed(1)} ${y(0)}L${x(t0).toFixed(1)} ${y(0)}Z"/>
      ${est.length > 1 ? `<path class="ln est" d="${line(est)}"/>` : ''}${real.length > 1 ? `<path class="ln" d="${line(real)}"/>` : ''}
      <g id="cx" hidden><line class="cross" y1="${T}" y2="${H - B}"/><circle r="5" class="dot"/></g>
      <rect class="hit" x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}"/></svg><div class="tip" id="ctip" hidden></div></div>
    <div class="dim chart-note">${esc(summary)}${!h.since ? ' Estimated from when downloads were added and removed.' : h.since > t0 ? ` Dashed: estimated from when downloads were added and removed, before ${esc(fmt(h.since))}.` : ''}</div>
    <details class="hist"><summary>View as a table</summary><div class="card-box"><table class="plain"><thead><tr><th>Month end</th><th>Space used</th></tr></thead><tbody>${months.concat([new Date(t1 * 1000)]).slice(-13).map((m, i, a) => {
      const at = i === a.length - 1 ? t1 : m.getTime() / 1000 - 1, p = [...pts].reverse().find((q) => q[0] <= at) ?? pts[0]
      return `<tr><td>${i === a.length - 1 ? 'Now' : m.toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' })}</td><td>${gb(p[1])}</td></tr>`
    }).join('')}</tbody></table></div></details>`
  const svg = $('svg', el), cx = $('#cx', el), tip = $('#ctip', el), box = $('.chart', el)
  const move = (e) => {
    const r = svg.getBoundingClientRect(), t = t0 + (((e.clientX - r.left) / r.width) * W - L) / (W - L - R) * (t1 - t0)
    const p = pts.reduce((best, q) => (Math.abs(q[0] - t) < Math.abs(best[0] - t) ? q : best), pts[0])
    cx.hidden = false; $('.cross', cx).setAttribute('x1', x(p[0])); $('.cross', cx).setAttribute('x2', x(p[0]))
    const dot = $('.dot', cx); dot.setAttribute('cx', x(p[0])); dot.setAttribute('cy', y(p[1]))
    tip.hidden = false; tip.innerHTML = `<b>${gb(p[1])}</b><span>${esc(fmt(p[0]))}${!h.since || p[0] < h.since ? ' · estimated' : ''}</span>`
    const px = (x(p[0]) / W) * box.clientWidth
    tip.style.left = Math.min(Math.max(px, 70), box.clientWidth - 70) + 'px'
  }
  const hide = () => { cx.hidden = true; tip.hidden = true }
  const hit = $('.hit', el); hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move); hit.addEventListener('pointerleave', hide)
}

/** Run a redraw of an admin panel and put the remote's highlight back on the same control afterwards. The panels redraw
    themselves (every 15 seconds for the torrent list, and after each save), which silently dropped the highlight to the
    top of the page and left a television with nothing selected. */
function keepFocus(root, fn) {
  const a = document.activeElement
  const mine = a && a !== document.body && root.contains(a)
  const at = mine ? [...root.querySelectorAll(FOCUSABLE)].indexOf(a) : -1
  // By what the control is (which torrent, which show, which person), not by where it sat: when a torrent moves to another
  // section between refreshes, the same position is another torrent's button, and the next OK acted on the wrong one.
  const sel = mine ? focusKey(a) : null
  fn()
  const same = sel ? root.querySelector(sel) : null
  if (same) same.focus({ preventScroll: true })
  else if (at >= 0) [...root.querySelectorAll(FOCUSABLE)][at]?.focus({ preventScroll: true })
}
/** The attributes that say which thing a Settings control acts on (and not its counts or sizes, which a refresh changes). */
const FOCUS_IDS = ['data-rm', 'data-trim', 'data-idx', 'data-gdel', 'data-season', 'data-gall', 'data-gexp', 'data-level', 'data-tmb', 'data-sf', 'data-ws', 'data-resh', 'data-dis', 'data-act', 'data-r', 'data-preset', 'data-s']
function focusKey(el) {
  const q = (v) => (window.CSS?.escape ? CSS.escape(v) : String(v).replace(/["\\]/g, '\\$&'))
  if (el.id) return '#' + q(el.id)
  const own = FOCUS_IDS.filter((n) => el.hasAttribute(n)).map((n) => `[${n}="${q(el.getAttribute(n))}"]`).join('')
  if (!own) return null
  // Within the same person's card, or the same part of the page (one torrent can have a Remove in three lists).
  const host = el.parentElement?.closest('[data-id]'), box = el.parentElement?.closest('[id]')
  const where = host ? `[data-id="${q(host.dataset.id)}"] ` : box ? `#${q(box.id)} ` : ''
  return `${where}${el.tagName.toLowerCase()}${own}`
}

function downloadsPanel(data, root) {
  const req = data.requirements
  root.innerHTML = `<h2 class="stitle2">Torrents &amp; seeding</h2>
    <h2 class="sec">Shows on the server</h2><div class="panel" id="tstatus"></div>
    <p class="dim lead">Everything Flix has pulled from BroadcasTheNet. BTN wants each torrent seeded until its <b>seeding goal</b> is met: <b>${req.minHours} hours or a ${req.minRatio}:1 ratio</b>, whichever comes first. Flix will not delete one before that, even if you ask. After that it is removed once nobody is watching it and either someone has finished it or its “Leaving soon” window has run out. Whole-season downloads finish even if you only watch part of them, so they can be seeded.</p>
    <h2 class="sec">Storage</h2><div class="panel" id="tstorage"><div id="tmeter"></div><div id="tchart" class="chart-wrap"></div><div id="tinfo"></div></div>
    <div id="trep"></div>
    <h2 class="sec">Downloads</h2><div class="tsum" id="tsum"></div><div id="tlist"></div><div id="thidden"></div><div id="thist"></div>`
  // Shared by the lists in storage() and by the Delete show dialog, which runs outside it: kept inside storage(), the
  // dialog's own call threw before it opened, so Delete show did nothing at all.
  const eps = (n) => `${n} episode${n === 1 ? '' : 's'}`
  const shortName = (x) => esc(x.group_name.includes(' - ') ? x.group_name.slice(x.group_name.lastIndexOf(' - ') + 3) : x.group_name)
  const storage = (d, h) => {
    const disk = d.disk, pct = disk ? Math.round((disk.free / disk.total) * 100) : 100
    // The safety margin new downloads never eat into (MIN_FREE_GB / MIN_FREE_PCT, the larger): "free" and the room a
    // download gets are not the same number, so both are shown and the state follows the room, not the raw free space.
    const floor = disk ? Math.max(d.minFreeGb * GIB, (d.minFreePct / 100) * disk.total) : 0, room = disk ? Math.max(0, disk.free - floor) : 0
    const state = !disk ? '' : disk.free < floor ? ['bad', 'Almost full'] : pct < d.warnFreePct || room < 50 * GIB ? ['warn', 'Getting low'] : ['ok', 'Healthy']
    const issues = (h?.issues ?? []).map((i) => `<li class="iss ${i.level}"><b>${esc(i.title)}</b><span>${esc(i.detail)}</span>${i.link ? `<a href="${esc(i.link)}">Fix</a>` : ''}</li>`).join('')
    // Everything finished on disk, biggest first. Torrents still short of their seeding goal are listed but cannot be
    // removed (BTN's rule), and are never in the grouped view below either.
    const fin = d.downloads.filter((x) => x.state === 'active' && !x.missing && (x.left ?? 0) === 0).sort((a, b) => b.size - a.size)
    const wait = fin.filter((x) => !x.seedMet)
    // Met BTN's seeding goal but somebody else has not finished it. Nothing deletes these on its own -- a viewer who has
    // not watched it may still want it -- but until now they appeared in no list at all, so the disk could fill with shows
    // only the admin was done with and the page said nothing about it. Listed, so the choice is yours to make.
    const heldForOthers = fin.filter((x) => x.seedMet && !x.deletable)
    const row = (x, action) => `<li class="trow"><div><b>${esc(x.series)}</b> <span class="dim">${shortName(x)}${x.is_pack ? ' · whole season' : ''}</span><div class="dim sm">${action.note}</div></div><span class="size">${gb(x.size)}</span>${action.btn ?? '<span></span>'}</li>`
    // Finished seeding, grouped the way the disk fills: a show, then its seasons, then the torrents inside them
    // (src/seeding-groups.ts decides what is in here, not this page). Only torrents that hold the whole thing and have met
    // BTN's seeding goal appear, so every row below can be removed. A season or a show offers one removal only when every
    // torrent under it has finished seeding; otherwise it names the ones still seeding and the finished episodes are
    // removed one at a time, which is what the Remove beside each of them does.
    const groups = d.finished ?? []
    const gKey = (g, season) => `${g.seriesId ?? g.series}|${season == null ? '' : season}`
    const tposter = (id) => (id == null ? '<span class="tpost"></span>' : `<img class="tpost" src="/api/art/${id}/poster" alt="" loading="lazy" decoding="async" onerror="this.style.visibility='hidden'">`)
    const chev = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>'
    // Show > season > episode, one line each. The Remove beside a show or a season takes only what everybody has watched
    // (and that has met BTN's seeding goal); Delete show takes the lot, behind a confirmation dialog.
    // A torrent with no series id (a folder Flix adopted, say) has no group to act on: the server read "null" as series 0
    // and removed nothing. Those are removed one at a time, by the Remove beside each.
    const gdel = (g, season, n, size, label, packs = 0) => g.seriesId == null ? '' : `<button class="rm-btn" data-gdel="${g.seriesId}" data-season="${season == null ? '' : season}" data-count="${n}" data-packs="${packs}" data-size="${gb(size)}" title="${label}: ${eps(n)}, ${gb(size)}" aria-label="${label}: ${eps(n)}, ${gb(size)}">${trash}<span>${label}</span></button>`
    const meta = (parts) => parts.filter(Boolean).join(' · ')
    const epRow = (it) => `<li class="fg-ep"><span class="fg-ep-name"><b>${esc(it.label)}</b><span class="dim sm">${it.partway?.length ? `${esc(it.partway.join(', '))} is partway through it` : it.heldFor.length ? `Not watched yet by ${esc(it.heldFor.join(', '))}` : 'Watched'}</span></span>
      <span class="fg-size">${gb(it.size)}</span><button class="rm-btn icon" data-rm="${it.torrentId}" title="Remove ${esc(it.label)}" aria-label="Remove ${esc(it.label)}">${trash}</button></li>`
    const seasonRow = (g, s) => {
      const k = gKey(g, s.season), open = openSeasons.has(k)
      return `<li class="fg-season${open ? ' open' : ''}"><div class="fg-head">
          <button class="fg-toggle" data-gexp="${esc(k)}" data-level="season" aria-expanded="${open}">${chev}<span class="fg-txt"><b>${s.season == null ? 'Specials' : 'Season ' + s.season}</b><span class="dim sm">${meta([gb(s.size), eps(s.items.length), `${s.watched} watched`, s.still.length ? `${s.still.length} still seeding` : ''])}</span></span></button>
          <span class="fg-act">${s.watched ? gdel(g, s.season, s.watched, s.watchedSize, 'Remove watched') : ''}</span></div>
        ${open ? `<ul class="fg-eps">${s.items.map(epRow).join('')}</ul>` : ''}</li>`
    }
    const showRow = (g) => {
      const k = gKey(g, null), open = openShows.has(k)
      return `<li class="fg-show${open ? ' open' : ''}"><div class="fg-head fg-show-head">
          <button class="fg-toggle" data-gexp="${esc(k)}" data-level="show" aria-expanded="${open}">${chev}${tposter(g.seriesId)}<span class="fg-txt"><b>${esc(g.series)}</b><span class="dim sm">${meta([gb(g.size), `${g.seasons.length} season${g.seasons.length === 1 ? '' : 's'}`, eps(g.episodes), `${g.watched} watched`])}</span>${g.still.length ? `<span class="dim sm">${g.still.length} more still seeding</span>` : ''}</span></button>
          <span class="fg-act">${g.watched ? gdel(g, null, g.watched, g.watchedSize, 'Remove watched') : ''}<button class="rm-btn danger-o" data-gall="${g.seriesId}" data-name="${esc(g.series)}" data-count="${g.episodes}" data-still="${g.still.length}" data-size="${gb(g.size)}" data-unwatched="${g.episodes - g.watched}" title="Delete every episode of ${esc(g.series)}" aria-label="Delete show ${esc(g.series)}">${trash}<span>Delete show</span></button></span></div>
        ${open ? `<ul class="fg-seasons">${g.seasons.map((s) => seasonRow(g, s)).join('')}</ul>` : ''}</li>`
    }
    // ---- Shows on the server, by where each one stands: watched? seeded? -------------------------------------------------------
    // One torrent is in exactly one of these, and a show is listed under every filter it has a torrent in. The first filter is
    // the one that matters: watched by everyone AND past BTN's seeding goal, so nothing is owed and nobody wants it. Those are
    // the same torrents the server's "Remove watched" takes (seeding-groups.ts), so a button here never promises more than it does.
    const CATS = {
      both: { chip: 'Seeded & watched', badge: 'Can remove', cls: 'ok', hint: 'Watched by everyone and BTN’s seeding goal is met: safe to remove.' },
      wnotS: { chip: 'Watched, still seeding', badge: 'Still seeding', cls: 'warn', hint: 'Watched by everyone, but BTN still wants it seeded. It cannot be removed yet.' },
      snotW: { chip: 'Seeded, not watched', badge: 'Not watched', cls: 'info', hint: 'Seeding goal met, but someone has not finished it. Removing it means downloading it again.' },
      other: { chip: 'Other', badge: 'Not done', cls: 'dim', hint: '' },
      // One watched episode inside a season pack that is otherwise kept. Removing it stops the whole pack seeding, so it asks first.
      packEp: { chip: '', badge: 'In season pack', cls: 'ok', hint: '' },
    }
    const catOf = (x) => {
      if ((x.left ?? 0) > 0) return 'other'
      const seen = !(x.notWatched?.length) && !(x.watching?.length)
      return x.seedMet ? (seen ? 'both' : 'snotW') : (seen ? 'wnotS' : 'other')
    }
    const ORDER = ['both', 'packEp', 'wnotS', 'snotW', 'other']
    const two = (n) => String(n).padStart(2, '0')
    const epLabel = (x) => x.season != null && (x.is_pack || x.episode == null) ? `Season ${x.season} (whole season)`
      : x.season != null ? `S${two(x.season)}E${two(x.episode)}${x.episode_end > x.episode ? 'E' + two(x.episode_end) : ''}` : (x.label || 'Episode')
    const shows = new Map()
    for (const x of d.downloads) {
      if (x.state !== 'active' || x.missing) continue
      const key = x.series_id != null ? 'id:' + x.series_id : 'n:' + x.series
      const g = shows.get(key) ?? shows.set(key, { key, seriesId: x.series_id ?? null, name: x.series, items: [], n: { both: 0, packEp: 0, wnotS: 0, snotW: 0, other: 0 }, size: { both: 0, packEp: 0, wnotS: 0, snotW: 0, other: 0 } }).get(key)
      const c = catOf(x), held = x.held ?? x.size ?? 0
      // A season pack is counted as the episodes in it, not as one: a 23-episode pack nobody has started is 23 not watched,
      // and an episode of it somebody watched is its own row that can go on its own.
      const live = (x.is_pack ? x.pack?.list ?? [] : []).filter((e) => e.status !== 'trimmed')
      if (!live.length || c === 'both') { const k = live.length || 1; g.items.push({ x, c, held, k }); g.n[c] += k; g.size[c] += held; continue }
      for (const f of x.packWatched ?? []) { g.items.push({ x, c: 'packEp', held: f.bytes, pk: f }); g.n.packEp++; g.size.packEp += f.bytes }
      const done = (x.left ?? 0) === 0 && x.seedMet
      const some = done ? live.filter((e) => e.status === 'some') : []
      for (const e of some) { g.items.push({ x, c: 'snotW', held: e.bytes, pk: e, anyway: true }); g.n.snotW++; g.size.snotW += e.bytes }
      const rest = live.filter((e) => e.status !== 'ready' && !some.includes(e))
      g.items.push({ x, c, held, k: rest.length }); g.n[c] += rest.length; g.size[c] += rest.reduce((n, e) => n + e.bytes, 0)
    }
    const all = [...shows.values()]
    const total = (c) => all.reduce((n, g) => n + g.n[c], 0), totalSize = (c) => all.reduce((n, g) => n + g.size[c], 0)
    const filt = statusFilter ?? (total('both') || total('packEp') ? 'both' : 'all') // nothing ready to remove: start on the whole list rather than an empty one
    const inF = (g) => filt === 'both' ? g.n.both + g.n.packEp : g.n[filt]
    const shownSize = (g) => filt === 'all' ? g.items.reduce((n, i) => n + (i.pk ? 0 : i.held), 0) : filt === 'both' ? g.size.both + g.size.packEp : g.size[filt]
    const list = all.filter((g) => filt === 'all' || inF(g) > 0).sort((a, b) => shownSize(b) - shownSize(a) || a.name.localeCompare(b.name)) // biggest first
    const chip = (id, label, n) => `<button type="button" class="fchip${filt === id ? ' on' : ''}" data-sf="${id}" aria-pressed="${filt === id}">${label}<span class="fc-n">${n}</span></button>`
    // Only the three that mean something on their own: the two ends of the watched/not-watched axis, and everything. "Watched,
    // still seeding" and "Other" are what a show becomes once it is neither, so they are counted in All and named by its badge.
    // Under a season pack: how far through it the house is, what already went, and -- when a watched episode is not offered for
    // removal -- exactly why, so an empty Seeded & watched list never leaves anyone guessing.
    const packNote = (x) => {
      const p = x.pack
      if (!p) return ''
      const lines = [`${p.watched} of ${p.episodes || '?'} episodes watched${p.trimmed.length ? ` · already removed: ${p.trimmed.join(', ')}` : ''}`]
      const kept = (p.list ?? []).filter((e) => e.status === 'kept')
      if (p.list) { if (kept.length) lines.push(`Kept for now: ${kept.slice(0, 4).map((k) => `${k.label} (${k.why})`).join(', ')}${kept.length > 4 ? ` and ${kept.length - 4} more` : ''}`) }
      else if (p.skipped.length) lines.push(`Kept for now: ${p.skipped.slice(0, 4).map((k) => `${k.label} (${k.why})`).join(', ')}${p.skipped.length > 4 ? ` and ${p.skipped.length - 4} more` : ''}`)
      else if (p.why && p.watched > p.trimmed.length) lines.push(`Watched episodes can’t be removed yet: ${p.why}`)
      return lines.map((l) => `<span class="dim sm">${esc(l)}</span>`).join('')
    }
    const rowOf = ({ x, c, held, pk, anyway }) => {
      if (pk && anyway) return `<li class="fg-ep"><span class="fg-ep-name"><b>${esc(pk.label)}</b><span class="dim sm">Watched by ${esc(pk.watchedBy.join(', '))} · not watched yet by ${esc(pk.waiting.join(', '))} · part of the ${esc(epLabel(x).replace(' (whole season)', ''))} pack, which finished seeding</span></span>
        <span class="badge ${CATS.snotW.cls}">${CATS.snotW.badge}</span><span class="fg-size">${gb(held)}</span>
        <button class="rm-btn icon" data-trim="${x.torrent_id}" data-idx="${pk.index}" data-anyway="1" data-waiting="${esc(pk.waiting.join(', '))}" data-label="${esc(pk.label)}" data-size="${gb(held)}" title="Remove anyway ${esc(pk.label)}" aria-label="Remove anyway ${esc(pk.label)} from the season pack">${trash}</button></li>`
      if (pk) return `<li class="fg-ep"><span class="fg-ep-name"><b>${esc(pk.label)}</b><span class="dim sm">Watched · part of the ${esc(epLabel(x).replace(' (whole season)', ''))} pack, which finished seeding</span></span>
        <span class="badge ok">${CATS.packEp.badge}</span><span class="fg-size">${gb(held)}</span>
        <button class="rm-btn icon" data-trim="${x.torrent_id}" data-idx="${pk.index}" data-label="${esc(pk.label)}" data-size="${gb(held)}" title="Remove ${esc(pk.label)} from the pack" aria-label="Remove ${esc(pk.label)} from the season pack">${trash}</button></li>`
      const note = c === 'wnotS' ? esc(x.seedNote || 'still seeding') : c === 'snotW' ? (x.watching?.length ? `${esc(x.watching.join(', '))} is partway through it` : `Not watched yet by ${esc(x.notWatched.join(', '))}`)
        : (x.left ?? 0) > 0 ? `${Math.round((x.progress ?? 0) * 100)}% downloaded` : `${esc(x.seedNote || 'still seeding')}${x.notWatched?.length ? ' · not watched yet by ' + esc(x.notWatched.join(', ')) : ''}`
      const can = (x.left ?? 0) === 0 && x.seedMet
      return `<li class="fg-ep"><span class="fg-ep-name"><b>${esc(epLabel(x))}</b><span class="dim sm">${c === 'both' ? 'Watched · seeding goal met' : note}</span>${packNote(x)}</span>
        <span class="badge ${CATS[c].cls}">${CATS[c].badge}</span><span class="fg-size">${gb(held)}</span>
        ${can ? `<button class="rm-btn icon" data-rm="${x.torrent_id}" title="${c === 'snotW' ? 'Remove anyway' : 'Remove'} ${esc(epLabel(x))}" aria-label="${c === 'snotW' ? 'Remove anyway' : 'Remove'} ${esc(epLabel(x))}">${trash}</button>` : '<span class="fg-gap"></span>'}</li>`
    }
    /** One trash per show, opening a menu: the safe removal first, the one that also takes unwatched episodes second and only
        when there is something unwatched left to take. Two trash icons side by side said nothing about which was which. */
    const delMenu = (g) => {
      if (g.seriesId == null) return '' // see gdel: its episodes each have their own Remove
      const own = g.items.filter((i) => !i.pk), done = own.filter((i) => (i.x.left ?? 0) === 0 && i.x.seedMet), total = own.reduce((n, i) => n + i.held, 0)
      // In episodes: a pack is every episode still in it, not one.
      const epsIn = (i) => Math.max(1, (i.x.pack?.list ?? []).filter((e) => e.status !== 'trimmed').length)
      const sum = (l) => l.reduce((n, i) => n + epsIn(i), 0)
      const watched = g.n.both + g.n.packEp, unwatched = sum(own) - sum(done)
      return `<span class="trash" data-tm="${g.seriesId}"><button class="rm-btn icon" data-tmb="${g.seriesId}" aria-haspopup="menu" aria-expanded="false" title="Remove episodes of ${esc(g.name)}" aria-label="Remove episodes of ${esc(g.name)}">${trash}</button>
        <span class="menu tmenu" role="menu" hidden>
          ${watched ? `<button role="menuitem" data-gdel="${g.seriesId}" data-season="" data-count="${watched}" data-packs="${g.n.packEp}" data-size="${gb(g.size.both + g.size.packEp)}" title="Remove watched: ${eps(watched)}">${tick}Remove watched <span class="dim">${watched}</span></button>` : ''}
          ${`<button role="menuitem" data-gall="${g.seriesId}" data-name="${esc(g.name)}" data-count="${sum(done)}" data-still="${unwatched}" data-size="${gb(done.reduce((n, i) => n + i.held, 0) || total)}" data-unwatched="${sum(done.filter((i) => i.c !== 'both'))}" title="Delete all of ${esc(g.name)}, watched or not">${trash}Delete all <span class="dim">${sum(own)}</span></button>`}
        </span></span>`
    }
    const stRow = (g) => {
      const k = 'st|' + g.key, open = openStatus.has(k)
      const badges = ORDER.filter((c) => g.n[c]).map((c) => `<span class="badge ${CATS[c].cls}">${g.n[c]} ${CATS[c].badge.toLowerCase()}</span>`).join('')
      const sorted = [...g.items].sort((a, b) => ORDER.indexOf(a.c) - ORDER.indexOf(b.c) || b.held - a.held || epLabel(a.x).localeCompare(epLabel(b.x), undefined, { numeric: true }))
      const size = shownSize(g)
      return `<li class="fg-show${open ? ' open' : ''}"><div class="fg-head fg-show-head">
          <button class="fg-toggle" data-gexp="${esc(k)}" data-level="status" aria-expanded="${open}">${chev}${tposter(g.seriesId)}<span class="fg-txt"><b>${esc(g.name)}</b><span class="st-badges">${badges}<span class="fg-size fg-size-in">${gb(size)}</span></span></span></button>
          <span class="fg-size">${gb(size)}</span>
          <span class="fg-act">${delMenu(g)}</span></div>
        ${open ? `<ul class="fg-eps">${sorted.map(rowOf).join('')}</ul>` : ''}</li>`
    }
    const canGo = total('both') + total('packEp'), packGo = total('packEp')
    const reclaim = totalSize('both') + totalSize('packEp')
    const pressure = disk && state[0] !== 'ok' ? `<span class="dim sm"> ${pct}% of the disk is free${reclaim ? ', so this is the place to start' : ''}.</span>` : ''
    const bulk = shows.size && canGo ? `<div class="st-sum"><span><b>${canGo}</b> episode${canGo === 1 ? '' : 's'} can be removed right now, freeing <b>${gb(reclaim)}</b>.${pressure}</span>
        <button class="rm-btn" id="bulk-rm" data-count="${canGo}" data-packs="${packGo}" data-size="${gb(reclaim)}">${trash}<span>Remove all watched</span></button></div>` : ''
    const empty = filt === 'both' ? (all.length ? 'Nothing is both seeded and watched yet. Shows move here once everyone has watched them and BTN’s seeding goal is met.' : 'Nothing downloaded yet. Press play on an episode and it shows up here.')
      : filt === 'all' ? 'Nothing downloaded yet.' : 'Nothing here.'
    $('#tstatus').innerHTML = `${bulk}<div class="fchips" role="group" aria-label="Filter shows">${chip('both', 'Watched & seeded', canGo)}${chip('snotW', 'Not watched, seeded', total('snotW'))}${chip('all', 'All', all.length)}</div>
      ${filt !== 'all' ? `<p class="dim sm st-hint">${CATS[filt].hint}</p>` : ''}
      ${list.length ? `<ul class="fg">${list.map(stRow).join('')}</ul>` : `<p class="dim sm">${empty}</p>`}`
    wire($('#tstatus'))
    const space = ''
    $('#tmeter').innerHTML = disk ? `<div class="meter wide ${state[0] === 'ok' ? 'met' : ''}"><span><b>${gb(disk.free)}</b> free of ${gb(disk.total)} (${pct}%) <em class="state ${state[0]}">${state[1]}</em></span><div class="m"><i style="width:${100 - pct}%"></i></div></div>
      <p class="dim sm" style="margin:6px 0 0">${gb(floor)} is kept empty as a safety margin, so <b>${gb(room)}</b> is left for new downloads.</p>` : ''    // What is using the disk, biggest first, and where each one stands against BTN's seeding goal: the five biggest were
    // listed with no state at all, so the one holding 30 GB could be finished seeding (and safe to remove) or hours short of
    // it with nothing saying which. A finished one gets the same Remove action as the lists above; a still-seeding one says
    // what is left and gets no button, because the app never offers a removal that would break BTN's rule.
    const big = d.downloads.filter((x) => x.state === 'active' && !x.missing).map((x) => ({ ...x, held: x.size * (x.progress ?? 0) })).sort((a, b) => b.held - a.held).slice(0, 5)
    const using = big.length ? `<div class="sub-h">Using the most space</div>
      <p class="dim sm" style="margin:0 0 8px;max-width:66ch">The five downloads holding the most disk. Only one that holds the whole thing and has met BTN's seeding goal can be removed; the others say what is still left.</p>
      <ul class="trows">${big.map((x) => {
        const finished = (x.left ?? 0) === 0 && !!x.seedMet
        const state = finished ? 'Finished seeding' : (x.left ?? 0) > 0 ? 'Still downloading' : 'Still seeding'
        const cls = finished ? 'ok' : (x.left ?? 0) > 0 ? 'info' : 'warn'
        // Still downloading says how much is still to come, never "100%" (a pack a few pieces short rounded up to it) and
        // nothing about the seeding goal: seeding starts once it is all here, so a goal "met" before then (the share ratio
        // can climb from uploading while it downloads) read as a contradiction.
        const pctOf = (p) => { const v = p * 100; return v >= 99.5 ? Math.min(99.9, Math.floor(v * 10) / 10).toFixed(1) : String(Math.round(v)) }
        const toGo = (n) => n >= GIB ? gb(n) : `${Math.max(1, Math.round(n / 2 ** 20))} MB`
        const left = (x.left ?? 0) > 0
          ? `${x.progress != null ? pctOf(x.progress) + '% downloaded' : 'still downloading'} · ${toGo(x.left)} to go${!x.dlspeed ? ' · not moving right now' : ''}`
          : finished ? `${x.seedNote || 'Seeding goal met'}${x.notWatched?.length ? ` · not watched yet by ${x.notWatched.join(', ')}` : ''}${x.leaving_at ? ' · leaving soon' : ''}` // escaped once, where it is drawn
          : (x.seedNote || `${Math.max(0, req.minHours - x.seedHours).toFixed(0)} h more seeding, or ratio ${x.ratio.toFixed(2)} of ${req.minRatio}:1`)
        return `<li class="trow tgrp"><div class="tgrp-body">${tposter(x.series_id)}<span class="tgrp-txt"><b>${esc(x.series)}</b>
            <span class="dim sm"><span class="badge ${cls}">${state}</span> ${shortName(x)}${x.is_pack ? ' · season pack' : ''} · ${esc(left)}</span></span></div>
          <span class="size">${gb(x.held)}</span>
          <span class="tacts">${finished ? `<button class="rm-btn" data-rm="${x.torrent_id}" aria-label="Remove ${esc(x.series)}">${trash}<span>Remove</span></button>` : ''}</span></li>`
      }).join('')}</ul>` : ''
    const fc = chartData?.fullInDays
    const heldSpace = '' // listed, with everything else, under Shows on the server above
    const forecast = fc == null ? '' : `<div class="dim sm" style="margin:6px 0">At the pace of the last two weeks, there is room for about <b>${fc} more day${fc === 1 ? '' : 's'}</b> of downloads before new shows are refused.</div>`
    $('#tinfo').innerHTML = `${forecast}${space}${heldSpace}${using}<div class="sub-h">Health</div>${issues ? `<ul class="issues">${issues}</ul>` : '<div class="dim sm">Everything looks healthy.</div>'}
      <div class="dim sm">${d.folder ? `Downloads folder: <code>${esc(d.folder)}</code>. Flix keeps its torrents here, takes over matching ones you download here yourself, and removes only what it put here.` : ''}${h?.backup ? `<br>Latest backup of accounts and watch history: ${esc(h.backup.replace(/^flix-|\.db$/g, ''))}` : ''}</div>
      <div class="dim sm" style="margin-top:8px">The diagnostic log records every play, error and slow moment. <a class="inl" href="/api/admin/diag/download" download>Download the log</a> to send it on when something goes wrong.</div>`
    wire($('#tinfo'))
    // Shows deleted on purpose. Their cards are off every screen until something new turns up in one, so this is the only
    // place they can be seen -- and the only place to bring one back before then.
    const hid = d.hidden ?? []
    $('#thidden').innerHTML = hid.length ? `<div class="sub-h">Hidden shows</div>
      <p class="dim sm" style="margin:0 0 8px;max-width:66ch">Deleted on purpose, so they are kept off the home screen, search and Discover. One comes back on its own when a new episode of it turns up, with its watch history intact; <b>Restore</b> brings it back now.</p>
      <ul class="trows">${hid.map((x) => `<li class="trow tgrp"><div class="tgrp-body">${tposter(x.seriesId)}<span class="tgrp-txt"><b>${esc(x.series)}</b><span class="dim sm">Hidden ${ago(x.hiddenAt)}</span></span></div><span class="size"></span><span class="tacts"><button class="btn sm-btn" data-resh="${(x.seriesIds ?? [x.seriesId]).join(',')}" data-name="${esc(x.series)}">Restore</button></span></li>`).join('')}</ul>` : ''
    wire($('#thidden'))
  }
  let chartData = null, lastHealth = data.health
  let statusFilter = null
  // Deleting, and the second press that confirms it, in one place. Every render makes new buttons -- this area is rebuilt
  // when the chart arrives, and again on every 15-second refresh -- so wire() attaches the handlers after each render
  // rather than once, which is why the buttons here used to go dead after the chart loaded.
  const tick = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>'
  const trash = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>'
  const openShows = new Set(), openSeasons = new Set(), openStatus = new Set()
  /** Take a row out with a short collapse, so the list closes up instead of jumping. */
  const leave = (el) => new Promise((done) => {
    if (!el || matchMedia('(prefers-reduced-motion: reduce)').matches) return done()
    el.style.maxHeight = el.offsetHeight + 'px'
    void el.offsetHeight
    el.classList.add('leaving')
    setTimeout(done, 280)
  })
  /** The first press arms a button (it turns red and counts down); `revert` puts it back if nobody presses again. */
  function arm(b, html, ms) {
    const was = b.innerHTML
    b.dataset.sure = '1'; b.classList.add('danger', 'armed'); b.style.setProperty('--arm', ms + 'ms')
    b.innerHTML = html
    setTimeout(() => { if (b.isConnected && b.dataset.sure === '1') { b.dataset.sure = ''; b.innerHTML = was; b.classList.remove('danger', 'armed') } }, ms)
  }
  const busy = (b, on) => { b.disabled = on; b.classList.toggle('busy', on); if (on) b.classList.remove('armed') }
  async function onRemove(b) {
    // Deleting a download is not undone by anything, so a second press confirms it, as everywhere else in Settings.
    if (b.dataset.sure !== '1') {
      if (b.classList.contains('rm-btn')) arm(b, '<span>Remove?</span>', 4000)
      else { arm(b, 'Press again to remove', 4000) }
      return
    }
    busy(b, true)
    try { await api('/api/admin/downloads/' + b.dataset.rm, null, 'DELETE'); await leave(b.closest('li')); draw(await api('/api/admin/downloads')); loadChart() } catch (e) { busy(b, false); b.classList.remove('danger'); b.textContent = e.message.includes('requirement') ? 'Not until goal met' : 'Failed'; b.disabled = true }
  }
  /**
   * Remove watched, beside a show or a season: only the episodes everyone has watched. The second press says how many and
   * how much space; the server leaves anything not watched by everyone, still seeding or being watched, and says so.
   */
  const packWarn = (p) => `<p>${eps(p)} of these ${p === 1 ? 'is' : 'are'} part of a season pack. Removing ${p === 1 ? 'it' : 'them'} <b>stops that pack seeding</b> from here on; BTN's seeding goal for it has already been met. Episodes of the pack nobody has watched yet stay on the server.</p>`
  async function onGroupRemove(b) {
    const n = Number(b.dataset.count) || 0, size = b.dataset.size || '', packs = Number(b.dataset.packs) || 0
    if (packs && b.dataset.sure !== '1') {
      const ok = await askConfirm({ title: `Remove ${eps(n)}?`, body: `<p>This deletes ${eps(n)} (${esc(size)}) that everyone has watched.</p>${packWarn(packs)}`, confirm: 'Remove and stop seeding' })
      if (!ok) { b.focus({ preventScroll: true }); return }
      b.dataset.sure = '1'
    }
    if (b.dataset.sure !== '1') { arm(b, `${trash}<span>Remove ${n}?</span><span class="rm-size"> · ${size}</span>`, 6000); return }
    busy(b, true)
    try {
      const r = await api('/api/admin/downloads/group-delete', { seriesId: Number(b.dataset.gdel), season: b.dataset.season === '' ? null : Number(b.dataset.season), mode: 'watched' })
      const why = (r.kept ?? []).slice(0, 3).map((k) => `${k.label} (${k.note})`).join(', ')
      flashNote(`Removed ${r.removed} watched episode${r.removed === 1 ? '' : 's'}${r.kept?.length ? `; kept ${r.kept.length}: ${why}${r.kept.length > 3 ? '…' : ''}` : ''}${r.failed?.length ? `; ${r.failed.length} could not be removed` : ''}`)
      draw(await api('/api/admin/downloads')); loadChart()
    } catch (e) { busy(b, false); b.classList.remove('danger'); b.innerHTML = `${trash}<span>Remove watched</span>`; flashNote(e.message) }
  }
  /** One watched episode of a season pack. Its torrent stops seeding when it goes, so a dialog says so first. */
  async function onTrim(b) {
    const anyway = b.dataset.anyway === '1'
    const ok = await askConfirm(anyway ? {
      title: `Remove ${b.dataset.label} anyway?`,
      body: `<p>${esc(b.dataset.label)} (${esc(b.dataset.size)}) has been watched, but <b>not yet by ${esc(b.dataset.waiting)}</b>. Removing it deletes the episode and <b>stops the season pack seeding</b> from here on. BTN's seeding goal for it has already been met.</p><p class="dim">If ${esc(b.dataset.waiting)} plays it later, it is downloaded again.</p>`,
      confirm: 'Remove anyway',
    } : {
      title: `Remove ${b.dataset.label}?`,
      body: `<p>${esc(b.dataset.label)} (${esc(b.dataset.size)}) is part of a season pack. Removing it deletes the watched episode and <b>stops the pack seeding</b> from here on. BTN's seeding goal for it has already been met.</p><p class="dim">Episodes of the pack nobody has watched yet stay on the server. Playing a removed episode again downloads it again.</p>`,
      confirm: 'Remove and stop seeding',
    })
    if (!ok) { b.focus({ preventScroll: true }); return }
    busy(b, true)
    try {
      const r = await api(`/api/admin/downloads/${b.dataset.trim}/trim`, { files: [Number(b.dataset.idx)], anyway })
      flashNote(`Removed ${r.labels.join(', ')} (${gb(r.freed)}); the season pack no longer seeds`)
      draw(await api('/api/admin/downloads')); loadChart()
    } catch (e) { busy(b, false); flashNote(e.message) }
  }
  /** Delete show: everything of it, watched or not, once the dialog is confirmed. */
  async function onShowDelete(b) {
    const n = Number(b.dataset.count) || 0, still = Number(b.dataset.still) || 0, unwatched = Number(b.dataset.unwatched) || 0
    const ok = await askConfirm({
      title: `Delete ${b.dataset.name}?`,
      body: `<p>This deletes all ${eps(n)} (${esc(b.dataset.size)}) from the server${unwatched ? `, including ${unwatched} that not everyone has watched yet` : ''}. Anyone who wants them later will have to download them again.</p>${still ? `<p class="dim">${eps(still)} still ${still === 1 ? 'owes' : 'owe'} BTN seeding time, so ${still === 1 ? 'it is' : 'they are'} deleted automatically as soon as the seeding goal is met.</p>` : ''}`,
      confirm: 'Delete show',
    })
    if (!ok) { b.focus({ preventScroll: true }); return }
    busy(b, true)
    try {
      const r = await api('/api/admin/downloads/group-delete', { seriesId: Number(b.dataset.gall), season: null, mode: 'all' })
      flashNote(`Deleted ${r.removed} episode${r.removed === 1 ? '' : 's'}${r.queued ? `; ${r.queued} more go${r.queued === 1 ? 'es' : ''} once seeded` : ''}${r.failed?.length ? `; ${r.failed.length} could not be removed` : ''}` + (r.hidden ? `. ${b.dataset.name} is hidden until a new episode turns up — Restore it any time under Settings → Torrents → Hidden shows` : ''))
      await leave(b.closest('.fg-show'))
      draw(await api('/api/admin/downloads')); loadChart()
    } catch (e) { busy(b, false); flashNote(e.message) }
  }
  /** Remove every episode that is seeded and watched, show by show, behind one confirmation. The server applies the same rule as
      the per-show button, so anything not watched by everyone or still owed to BTN is left alone and counted. */
  async function onBulkRemove(b) {
    const ids = [...new Set(lastData.downloads.filter((x) => x.state === 'active' && !x.missing && x.series_id != null && ((x.packWatched?.length ?? 0) > 0 || ((x.left ?? 0) === 0 && x.seedMet && !(x.notWatched?.length) && !(x.watching?.length)))).map((x) => x.series_id))]
    const n = Number(b.dataset.count) || 0, packs = Number(b.dataset.packs) || 0
    const ok = await askConfirm({ title: `Remove ${eps(n)}?`, body: `<p>This deletes ${eps(n)} (${esc(b.dataset.size)}) that everyone has watched and that have met BTN’s seeding goal. Anyone who wants them later will have to download them again.</p>${packs ? packWarn(packs) : ''}`, confirm: packs ? 'Remove and stop seeding' : 'Remove them' })
    if (!ok) { b.focus({ preventScroll: true }); return }
    busy(b, true)
    let removed = 0, failed = 0
    for (const seriesId of ids) {
      try { removed += (await api('/api/admin/downloads/group-delete', { seriesId, season: null, mode: 'watched' })).removed ?? 0 } catch { failed++ }
    }
    // Ones with no series id cannot go by show (see gdel): each finished, watched one is removed on its own.
    for (const x of lastData.downloads.filter((x) => x.state === 'active' && !x.missing && x.series_id == null && (x.left ?? 0) === 0 && x.seedMet && !(x.notWatched?.length) && !(x.watching?.length))) {
      try { await api('/api/admin/downloads/' + x.torrent_id, null, 'DELETE'); removed++ } catch { failed++ }
    }
    flashNote(`Removed ${removed} watched episode${removed === 1 ? '' : 's'}${failed ? `; ${failed} show${failed === 1 ? '' : 's'} could not be cleared` : ''}`)
    draw(await api('/api/admin/downloads')); loadChart()
  }
  /** Opening a show or a season. Kept in this page rather than the element, so a refresh does not close what is open. */
  function onToggle(b) {
    const k = b.dataset.gexp, set = b.dataset.level === 'status' ? openStatus : b.dataset.level === 'show' ? openShows : openSeasons
    if (set.has(k)) set.delete(k); else set.add(k)
    draw(lastData)
    const again = [...root.querySelectorAll('[data-gexp]')].find((el) => el.dataset.gexp === k)
    if (again) again.focus({ preventScroll: true })
  }
  /** Puts away any open trash menu (a click elsewhere, or another trash opening). */
  // Defensive: a row re-rendered under a press can leave a .trash without its menu or its button.
  const closeTrash = () => root.querySelectorAll('.trash').forEach((w) => {
    const m = w.querySelector('.tmenu'), b = w.querySelector('[data-tmb]')
    if (m) m.hidden = true
    if (b) b.setAttribute('aria-expanded', 'false')
  })
  const onDocClick = (e) => { if (!e.target.closest?.('.trash')) closeTrash() }
  document.addEventListener('click', onDocClick) // taken off in this panel's cleanup, below
  function wire(el) {
    if (!el) return
    el.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => onRemove(b) })
    el.querySelectorAll('[data-trim]').forEach((b) => { b.onclick = () => onTrim(b) })
    el.querySelectorAll('[data-gdel]').forEach((b) => { b.onclick = () => onGroupRemove(b) })
    el.querySelectorAll('[data-gall]').forEach((b) => { b.onclick = () => onShowDelete(b) })
    el.querySelectorAll('[data-resh]').forEach((b) => { b.onclick = async () => {
      try { await api('/api/admin/hidden/restore', { seriesIds: b.dataset.resh.split(',').map(Number) }); flashNote(`${b.dataset.name} is back`); draw(await api('/api/admin/downloads')); loadChart() } catch (e) { flashNote(e.message) }
    } })
    el.querySelectorAll('[data-gexp]').forEach((b) => { b.onclick = () => onToggle(b) })
    el.querySelectorAll('[data-sf]').forEach((b) => { b.onclick = () => {
      statusFilter = b.dataset.sf; draw(lastData)
      root.querySelector(`[data-sf="${statusFilter}"]`)?.focus({ preventScroll: true })
    } })
    // Read the row from the event, not from the captured button: the panel is re-rendered between presses, so the element
    // this handler closed over can already be detached and its parentElement null.
    el.querySelectorAll('[data-tmb]').forEach((b) => { b.onclick = (e) => {
      e.stopPropagation()
      const btn = e.currentTarget, w = btn.closest('.trash'), menu = w?.querySelector('.tmenu')
      if (!w || !menu) return
      const was = !menu.hidden
      closeTrash()
      if (!was) { menu.hidden = false; btn.setAttribute('aria-expanded', 'true') }
    } })
    el.querySelectorAll('#bulk-rm').forEach((b) => { b.onclick = () => onBulkRemove(b) })
    el.querySelectorAll('[data-ws]').forEach((b) => { b.onclick = async () => {
      try { await api(`/api/admin/downloads/${b.dataset.ws}/when-seeded`, { on: b.getAttribute('aria-pressed') !== 'true' }); draw(await api('/api/admin/downloads')) } catch (e) { flashNote(e.message) }
    } })
  }

  const meter = (label, v, max, met) => `<div class="meter wide${met ? ' met' : ''}"><span>${label}</span><div class="m"><i style="width:${Math.min(100, (v / max) * 100)}%"></i></div></div>`
  const card = (x, kind) => {
    const sub = shortName(x) + (x.resolution ? ' · ' + esc(x.resolution) : '') + (x.is_pack ? ' · whole season' : '') + (x.origin === 'auto' ? ' · fetched ahead of time' : x.origin === 'adopted' ? ' · from your Downloads folder' : '')
    let badge, body = ''
    if (x.missing) { badge = '<span class="badge warn">Missing</span>'; body = '<div class="dim sm">Flix lost track of this torrent in the download engine; it will be tidied up shortly.</div>' }
    else if (kind === 'dl') {
      badge = `<span class="badge info">Downloading ${Math.round(x.progress * 100)}%</span>`
      body = `<div class="meter wide met"><span>${gb(x.size * x.progress)} of ${gb(x.size)}${x.dlspeed ? ' · ' + mbps(x.dlspeed) : ''}${x.eta && x.dlspeed ? ' · ' + dur(x.eta) + ' left' : ''}${!x.dlspeed ? ' · waiting for peers (' + x.seeds + ' seeders)' : ''}</span><div class="m"><i style="width:${x.progress * 100}%"></i></div></div>`
    } else {
      badge = x.seedMet ? '<span class="badge ok">Goal met</span>' : '<span class="badge warn">Seeding</span>'
      body = `<div class="meters">${meter(`Ratio ${x.ratio.toFixed(2)} of ${req.minRatio}:1`, x.ratio, req.minRatio, x.ratio >= req.minRatio)}${meter(`${x.seedHours.toFixed(1)} h of ${req.minHours} h seeded`, x.seedHours, req.minHours, x.seedHours >= req.minHours)}</div>
        <div class="dim sm">${x.seedMet ? 'Either one is enough, so BTN is satisfied.' : 'Either one is enough. Uploaded ' + gb(x.uploaded) + (x.upspeed ? ' · now sending ' + mbps(x.upspeed) : '') + '.'}</div>`
    }
    const rs = (x.reasons || []).filter((r) => !/^BTN seeding|^waiting for|^not yet watched by/.test(r) && r !== 'still downloading')
    const when = (h) => ({ partway: 'partway through', queued: 'lined up to watch', ahead: 'fetched ahead of time', unwatched: 'can watch it, hasn’t yet' }[h.state]) + (h.lapsesAt ? `, lapses in ${dur(h.lapsesAt - Date.now() / 1000)}` : '')
    // Who is keeping it on disk. Anyone allowed to watch it who hasn't yet holds it too. A hold from starting it lapses if they never come back to it.
    const held = (x.holders || []).length ? `<div class="sm"><span class="dim">Held by</span> ${x.holders.map((h) => `<b>${esc(h.name)}</b> <span class="dim">(${when(h)})</span>`).join(', ')}</div>` : x.deletable ? '' : '<div class="dim sm">Held by nobody.</div>'
    const leaving = x.leaving_at && !x.deletable ? `<div class="dim sm">Leaving soon: removed in ${dur(Math.max(0, x.leaving_at - Date.now() / 1000))} unless someone presses play.</div>` : ''
    const asked = x.remove_when_seeded ? `<div class="dim sm">Goes as soon as the seeding goal is met${x.waitingFor?.length ? ` and ${esc(x.waitingFor.join(', '))} finishes` : ''}.</div>` : ''
    const why = (x.deletable ? (x.windowPassed ? '<div class="dim sm">Done: its “Leaving soon” window ran out before anyone opened it, so it will be removed on the next sweep.</div>' : '<div class="dim sm">Done: will be removed on the next sweep.</div>') : '') + held + leaving + asked + (!x.deletable && rs.length ? `<div class="dim sm">Kept: ${esc(rs.join(' · '))}</div>` : '')
    return `<div class="tcard"><div class="thead"><div><b>${esc(x.series)}</b><div class="dim sm">${sub}</div></div>${badge}</div>${body}${why}
      <div class="tfoot"><span class="dim sm">Added ${ago(x.added_at)} · ${gb(x.size * (x.progress ?? 0))} on disk</span><span>${x.missing || x.deletable ? '' : `<button class="btn sm-btn" data-ws="${x.torrent_id}" aria-pressed="${!!x.remove_when_seeded}">${x.remove_when_seeded ? '✓ Remove when seeded' : 'Remove when seeded'}</button> `}<button class="btn sm-btn" data-rm="${x.torrent_id}">Remove</button></span></div></div>`
  }
  let lastData = data
  const draw = (d) => {
    lastData = d
    const act = d.downloads.filter((x) => x.state === 'active'), gone = d.downloads.filter((x) => x.state !== 'active')
    const dl = act.filter((x) => !x.missing && x.left > 0), seed = act.filter((x) => !x.missing && x.left === 0 && !x.seedMet), done = act.filter((x) => !x.missing && x.left === 0 && x.seedMet), miss = act.filter((x) => x.missing)
    storage(d, lastHealth)
    $('#tsum').innerHTML = act.length ? [[dl.length, 'downloading'], [seed.length, 'seeding'], [done.length, 'goal met']].map(([n, l]) => `<div class="stat"><b>${n}</b><span>${l}</span></div>`).join('') : ''
    const sec = (title, list, kind) => list.length ? `<div class="sub-h">${title}</div><div class="tgrid">${list.map((x) => card(x, kind)).join('')}</div>` : ''
    $('#tlist').innerHTML = (act.length ? '' : '<p class="dim sm">Nothing downloaded yet. Press play on an episode and it shows up here.</p>')
      + sec('Downloading', dl, 'dl') + sec('Seeding · goal not met yet', seed, 'seed') + sec('Seeding goal met', done, 'seed') + sec('Needs attention', miss, 'dl')
    // The list redraws every 15 seconds; one that was opened to read stays open.
    const histOpen = !!$('#thist details')?.open
    $('#thist').innerHTML = gone.length ? `<details class="hist"><summary>Removed (${gone.length})</summary><ul class="trows">${gone.slice(0, 50).map((x) => `<li class="trow"><div><b>${esc(x.series)}</b> <span class="dim">${shortName(x)}</span><div class="dim sm">${esc(x.remove_reason || '')}</div></div><span class="size dim">${x.removed_at ? ago(x.removed_at) : ''}</span><span></span></li>`).join('')}</ul></details>` : ''
    if (histOpen) { const h = $('#thist details'); if (h) h.open = true }
    wire(root)
  }
  const reports = (list) => {
    $('#trep').innerHTML = list.length ? `<h2 class="sec">Reported problems</h2><ul class="trows">${list.map((r) => `<li class="trow"><div><b>${esc(r.series || 'Unknown show')}</b> <span class="dim">${esc(r.label || '')}</span>
        <div class="dim sm">${esc(r.user || '?')} · ${ago(r.created_at)} · ${r.kind === 'auto' ? 'failed on its own' : 'reported by a viewer'}${r.group_name ? ' · ' + esc(r.group_name) + ' · ' + esc(r.resolution || '') + ' · ' + (r.seeders ?? 0) + ' seeders' : ''}${r.message ? ' · ' + esc(r.message) : ''}</div></div><span></span>
        <button class="btn sm-btn" data-dis="${r.id}">Dismiss</button></li>`).join('')}</ul>
      <button class="btn sm-btn" data-dis="all" style="margin-top:10px">Dismiss all</button>` : ''
    $('#trep').querySelectorAll('[data-dis]').forEach((b) => b.onclick = async () => {
      await api('/api/admin/reports/resolve', { id: b.dataset.dis === 'all' ? 'all' : +b.dataset.dis }).catch(() => {})
      reports((await api('/api/admin/reports').catch(() => ({ reports: [] }))).reports)
    })
  }
  const loadChart = async () => { chartData = await api('/api/admin/storage').catch(() => chartData); if (chartData) { storageChart($('#tchart'), chartData); storage(lastData, lastHealth) } }
  draw(data); reports(data.reports ?? []); loadChart()
  const t = setInterval(async () => {
    // Nobody is looking at the torrent list (another Settings tab, or the app in the background): the three requests and the
    // redraw of a few hundred rows were a pointless hitch every 15 seconds, felt most on a TV.
    if (document.hidden || !/^#\/settings(\/torrents)?$/.test(location.hash)) return
    // A failed refresh leaves the page as it is. Falling back to the data the page opened with brought back torrents that
    // had been removed since.
    const d = await api('/api/admin/downloads').catch(() => null)
    if (!d) return
    lastHealth = await api('/api/admin/health').catch(() => lastHealth)
    const rp = (await api('/api/admin/reports').catch(() => null))?.reports
    // Not while a Remove is waiting for its second press (the redraw would put the button back and lose the first one), nor
    // while a trash menu is open (it was redrawn closed, under the hand or the remote's highlight).
    if (root.querySelector('[data-sure="1"], .tmenu:not([hidden])')) return
    if (!rp) { keepFocus(root, () => draw(d)); return }
    keepFocus(root, () => { draw(d); reports(rp) })
  }, 15000)
  const t2 = setInterval(loadChart, 300000)
  let rz; const onResize = () => { clearTimeout(rz); rz = setTimeout(() => chartData && storageChart($('#tchart'), chartData), 150) }
  addEventListener('resize', onResize)
  const prevCleanup = cleanup
  cleanup = () => { prevCleanup?.(); clearInterval(t); clearInterval(t2); clearTimeout(rz); removeEventListener('resize', onResize); document.removeEventListener('click', onDocClick) }
}

function familyPanel(data, root) {
  const all = data.ratings
  let users = data.users
  const onList = (u) => u.allowed ?? all
  const paint = () => keepFocus(root, paintNow)
  const paintNow = () => {
    root.innerHTML = `<h2 class="stitle2">Family</h2>
      <p class="dim" style="max-width:66ch">Only you can add people. Choose which ratings each person can watch; anything above their level is hidden completely. Shows with no known rating count as <b style="color:var(--fg)">Unrated</b>, so turn that off for kids.</p>
      ${data.ratingLookup ? '' : '<p class="notice">Ratings are not looked up yet. Add an OMDb key under Settings → OMDb (IMDb ratings are looked up automatically) or a TMDB key.</p>'}
      <div class="people">${users.map((u) => `<div class="person rise" data-id="${u.id}">
        <div class="who"><span class="avatar has-art" style="width:44px;height:44px;cursor:default">${avMark(u.avatar, u.name)}</span><div><b>${esc(u.name)}</b>${u.id === me.id ? ' <span class="chip">You</span>' : ''}${u.is_admin ? ' <span class="chip">Admin</span>' : ''}
        <div class="dim" style="font-size:13px">${u.is_admin ? 'Admins can watch everything' : u.allowed ? 'Limited' : 'Everything'}${u.hasPassword ? '' : ' · No password'}</div></div></div>
        <div class="rcell">${u.is_admin ? '<span class="dim">All ratings</span>' : ratingPills(all, onList(u))}</div>
        <div class="pact"><button class="btn pmore" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Manage ${esc(u.name)}"><span class="pm-l">Manage</span> <span aria-hidden="true">⋯</span></button>
        <div class="pmenu" role="menu" hidden><button data-act="pw" role="menuitem">${u.hasPassword ? 'Reset password' : 'Set password'}</button>
        <button data-act="invite" role="menuitem">Sign-in link</button>
        <button data-act="pin" role="menuitem">${u.hasPin ? 'Change PIN' : 'Set PIN'}</button>
        ${u.id === me.id ? '' : `<button data-act="role" role="menuitem">${u.is_admin ? 'Remove admin' : 'Make admin'}</button><button data-act="rm" role="menuitem" class="danger">Remove</button>`}</div></div>
        <div class="pwrow" hidden><input class="field" type="password" placeholder="New password (8+ characters)" autocomplete="new-password"><button class="btn primary" data-act="pwsave" style="padding:10px 16px">Save</button><span class="dim msg"></span></div>
        <div class="pwrow pinrow" hidden><input class="field" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8" placeholder="4 to 8 digits" autocomplete="off"><button class="btn primary" data-act="pinsave" style="padding:10px 16px">Save</button>${u.hasPin ? '<button class="btn" data-act="pinclear" style="padding:10px 16px">Remove PIN</button>' : ''}
        <span class="dim" style="flex-basis:100%;font-size:13px">Asked when someone switches to ${esc(u.name)} on a shared device, so kids can’t open an adult’s profile. A password or sign-in link still works.</span></div>
        <div class="pwrow invrow" hidden><input class="field" readonly aria-label="Sign-in link"><button class="btn primary" data-act="copy" style="padding:10px 16px">Copy</button><button class="btn" data-act="share" style="padding:10px 16px" hidden>Share</button>
        <span class="dim" style="flex-basis:100%;font-size:13px">Send this to ${esc(u.name)}. Opening it on their phone, tablet or TV signs that device in with no password. It works once and expires in 7 days.</span></div></div>`).join('')}</div>
      <h2 class="sec">Add a family member</h2>
      <form id="uf" class="person"><div class="row-form"><input class="field" name="name" placeholder="Username" autocomplete="off" required><input class="field" name="password" type="password" placeholder="Password (8+ characters)" autocomplete="new-password"></div>
        <p class="dim" style="font-size:13px;margin:0">Kids (not an admin, and not allowed TV-MA) don’t need a password: leave it empty and they sign in with just their name.</p>
        <div><div class="dim" style="font-size:13px;margin-bottom:8px">Can watch:</div>${ratingPills(all, all, 'id="newr"')}
        <div class="presets"><span class="dim">Quick pick</span>${Object.keys(PRESETS).map((k) => `<button type="button" class="preset" data-preset="${k}" aria-pressed="false">${k}</button>`).join('')}</div></div>
        <div class="row-form"><label class="dim"><input type="checkbox" name="isAdmin"> Admin</label><button class="btn primary">Add person</button><span id="um" class="dim" role="status"></span></div></form>`
    wire()
  }
  const patch = async (id, body) => { const r = await api('/api/admin/users/' + id, body, 'PATCH'); users = users.map((u) => (u.id === id ? r : u)); return r }
  const wire = () => {
    root.querySelectorAll('.person[data-id]').forEach((card) => {
      const id = +card.dataset.id, u = () => users.find((x) => x.id === id), msg = $('.msg', card)
      card.querySelectorAll('.rpill').forEach((b) => b.onclick = async () => {
        const cur = onList(u()), r = b.dataset.r, next = cur.includes(r) ? cur.filter((x) => x !== r) : [...cur, r]
        b.setAttribute('aria-pressed', String(next.includes(r)))
        try { await patch(id, { allowedRatings: all.filter((x) => next.includes(x)) }); const l = $('.who .dim', card); if (l) l.textContent = u().allowed ? 'Limited' : 'Everything' }
        catch (e) { b.setAttribute('aria-pressed', String(cur.includes(r))); flashNote(e.message) }
      })
      const more = $('.pmore', card), menu = $('.pmenu', card)
      const shut = () => { menu.hidden = true; more.setAttribute('aria-expanded', 'false') }
      more.onclick = (e) => {
        e.stopPropagation()
        root.querySelectorAll('.pmenu').forEach((m) => { if (m !== menu) { m.hidden = true; m.parentElement.querySelector('.pmore')?.setAttribute('aria-expanded', 'false') } })
        menu.hidden = !menu.hidden; more.setAttribute('aria-expanded', String(!menu.hidden))
        if (!menu.hidden) menu.querySelector('button')?.focus({ preventScroll: true })
      }
      menu.addEventListener('click', (e) => e.stopPropagation())
      menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); shut(); more.focus() } })
      card.querySelectorAll('[data-act]').forEach((b) => b.onclick = async () => {
        const act = b.dataset.act
        // Everything in the menu but a first tap on Remove (which asks for a second) is done with the menu.
        if (b.closest('.pmenu') && !(act === 'rm' && b.dataset.sure !== '1')) shut()
        if (act === 'pw') { const row = $('.pwrow', card); row.hidden = !row.hidden; if (!row.hidden) $('input', row).focus() }
        else if (act === 'pwsave') { try { await patch(id, { password: $('.pwrow input', card).value }); msg.textContent = 'Password changed. They were signed out.'; $('.pwrow input', card).value = ''; $('[data-act=pw]', card).textContent = 'Reset password' } catch (e) { msg.textContent = e.message } }
        else if (act === 'pin') { const row = $('.pinrow', card); row.hidden = !row.hidden; if (!row.hidden) $('input', row).focus() }
        else if (act === 'pinsave' || act === 'pinclear') {
          try { await patch(id, { pin: act === 'pinclear' ? null : $('.pinrow input', card).value }); paint() } catch (e) { flashNote(e.message) }
        }
        else if (act === 'invite') {
          try {
            const r = await api(`/api/admin/users/${id}/invite`, {}); const url = `${location.origin}/#/join/${r.token}`
            const row = $('.invrow', card); row.hidden = false; const f = $('input', row); f.value = url; f.focus(); f.select()
            if (navigator.share) $('[data-act=share]', row).hidden = false
          } catch (e) { flashNote(e.message) }
        }
        else if (act === 'copy') { const f = $('.invrow input', card); f.select(); try { await navigator.clipboard.writeText(f.value); b.textContent = 'Copied' } catch { document.execCommand?.('copy'); b.textContent = 'Copied' } setTimeout(() => { b.textContent = 'Copy' }, 2000) }
        else if (act === 'share') navigator.share({ title: 'Flix', text: `Sign in to Flix as ${u().name}`, url: $('.invrow input', card).value }).catch(() => {})
        else if (act === 'role') { try { await patch(id, { isAdmin: !u().is_admin }); paint() } catch (e) { flashNote(e.message) } }
        else if (act === 'rm') {
          if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = `Tap again to remove ${u().name}`; setTimeout(() => { b.dataset.sure = ''; b.textContent = 'Remove' }, 4000); return }
          try { await api('/api/admin/users/' + id, null, 'DELETE'); users = users.filter((x) => x.id !== id); paint() } catch (e) { flashNote(e.message) }
        }
      })
    })
    const nr = $('#newr')
    // Which quick pick the ratings now amount to, if any: changing a pill by hand moves the highlight (or clears it).
    const litPreset = () => {
      const on = [...nr.querySelectorAll('.rpill')].filter((p) => p.getAttribute('aria-pressed') === 'true').map((p) => p.dataset.r).join()
      root.querySelectorAll('[data-preset]').forEach((b) => b.setAttribute('aria-pressed', String((PRESETS[b.dataset.preset] ?? all).join() === on)))
    }
    nr.querySelectorAll('.rpill').forEach((b) => b.onclick = () => { b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true')); litPreset() })
    root.querySelectorAll('[data-preset]').forEach((b) => b.onclick = () => { const set = PRESETS[b.dataset.preset] ?? all; nr.querySelectorAll('.rpill').forEach((p) => p.setAttribute('aria-pressed', String(set.includes(p.dataset.r)))); litPreset() })
    litPreset()
    $('#uf').onsubmit = async (e) => {
      e.preventDefault(); const f = new FormData(e.target)
      const picked = [...nr.querySelectorAll('.rpill')].filter((p) => p.getAttribute('aria-pressed') === 'true').map((p) => p.dataset.r)
      try {
        const u = await api('/api/admin/users', { name: f.get('name'), password: f.get('password'), isAdmin: !!f.get('isAdmin'), allowedRatings: picked })
        users = [...users, { id: u.id, name: u.name, is_admin: !!u.is_admin, allowed: u.allowed, hasPassword: !!f.get('password') }]; paint(); $('#um').textContent = `Added ${u.name}`
      } catch (err) { $('#um').textContent = err.message }
    }
  }
  paint()
  // A click anywhere else closes an open Manage menu. Once per visit, and taken off when Settings is left.
  const closeMenus = () => root.querySelectorAll('.pmenu:not([hidden])').forEach((m) => { m.hidden = true; m.parentElement.querySelector('.pmore')?.setAttribute('aria-expanded', 'false') })
  addEventListener('click', closeMenus)
  const prevCleanup = cleanup
  cleanup = () => { prevCleanup?.(); removeEventListener('click', closeMenus) }
}

/** The encoder section: what the box is actually using, how, and the two choices that matter. */
function playbackSection(tc) {
  if (!tc) return ''
  const chip = tc.encoder === 'h264_qsv' ? 'Quick Sync' : tc.encoder === 'h264_vaapi' ? 'VAAPI' : ''
  const enc = tc.encoder === 'libx264'
    ? 'this CPU (libx264)'
    : `${chip} (${tc.encoder}) on the GPU${tc.gpuScale ? ', resizing there too' : ''}`
  const why = tc.encoder !== 'libx264' ? '' : !tc.hardwareAllowed ? 'Hardware is switched off below.'
    : !tc.gpuDevice ? 'This container cannot see /dev/dri, so the GPU is not available to Flix.'
      : 'The GPU is visible but its encoder would not open a session, so the CPU is doing the work.'
  // Conversion simply happens when a file needs it; the switch below decides what is downloaded.
  const rows = [
    ['economy', 'Economy', 'holds two streams at once on this box (4.8x real time at 1080p)'],
    ['balanced', 'Balanced', 'the best picture that still holds one stream (3.6x)'],
    ['best', 'Best', 'needs a faster machine: falls behind real time here (2.2x)'],
  ]
  return `<div id="s-playback" class="ssec"><h2 class="stitle2">Playback</h2>
      <p class="dim" style="max-width:66ch">How hard the box works to convert a file the player cannot take as it is. A file it can play directly is not converted at all, and when only the sound needs it the picture is copied, so this only applies to the rare file whose picture has to be converted. That happens on its own, with nothing to allow.</p>
      <div class="dim" role="status">Converting with <b>${esc(enc)}</b>${tc.rateControl ? `, rate control ${esc(tc.rateControl)}` : ''}${tc.steppedDown ? ' · stepped down by itself after falling behind' : ''}</div>
      ${why ? `<p class="dim" style="max-width:66ch">${esc(why)}</p>` : ''}
      <form id="tpf" class="person">
        <label class="dim"><input type="checkbox" id="thw"${tc.hardwareAllowed ? ' checked' : ''}> Use this box's GPU to convert, when it has one<span class="dim"> — Quick Sync on Intel. If it turns out not to work, Flix uses the CPU by itself and never refuses to play a file.</span></label>
        <label class="dim" for="tprofile">Quality</label>
        <select class="field" id="tprofile" name="profile" aria-describedby="tprofd">${rows.map(([v, l, d]) => `<option value="${v}" data-d="${esc(d)}"${tc.profile === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <div class="dim sm" id="tprofd">${esc(((rows.find(([v]) => v === tc.profile) ?? rows[1])[2]).replace(/^./, (c) => c.toUpperCase()))}.</div>
        <label class="dim"><input type="checkbox" id="tnever"${tc.mode === 'off' ? ' checked' : ''}> Only download copies that play as they are (H.264), so nothing has to be converted</label>
        <div class="row-form"><button type="button" class="btn" id="trest">Test the encoder again</button></div>
        <div class="dim" id="tm2" role="status"></div></form></div>`
}

/** Downloads slow down while something plays: a switch, and how fast they may still go. */
function paceSection(pc) {
  if (!pc) return ''
  return `<div id="s-pace" class="ssec"><h2 class="stitle2">While you watch</h2>
      <p class="dim" style="max-width:66ch">A show can freeze when downloads and playback fight over the same drive. While something plays, Flix holds the download speed down to the limit below, and lets it go again a minute after you stop.</p>
      <form id="pcf" class="person">
        <label class="dim"><input type="checkbox" id="pcon"${pc.enabled ? ' checked' : ''}> Downloads slow down while you watch</label>
        <label class="dim" for="pccap">Speed limit while watching (KB/s) — 2500 is about 20 Mbps</label>
        <div class="row-form"><input class="field" id="pccap" type="number" min="100" step="100" value="${esc(String(pc.capKbps))}"><button type="button" class="btn" id="pcsave">Save</button></div>
        <div class="dim" id="pcm" role="status"></div></form></div>`
}

/** How well the box has done at rating its shows, and what is feeding it: the answer to "why does this show have no stars".
    `ask` is the request for it, shared by the redraws of one visit (see settingsPanel). */
async function ratingStatus(el, ask = () => api('/api/admin/ratings')) {
  if (!el) return
  const n = (x) => Number(x).toLocaleString()
  try {
    const r = await ask()
    if (!el.isConnected) return
    const sources = [r.omdb.configured ? `OMDb (${n(r.omdb.today)} of ${n(r.omdb.cap)} lookups used today${r.omdb.resumesAt ? `; it is refusing for now, asked again at ${new Date(r.omdb.resumesAt * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''})` : 'OMDb: no key', r.tmdb ? 'TMDB' : 'TMDB: no key', r.tvmaze ? 'TVmaze' : ''].filter(Boolean).join(' · ')
    const pct = (a) => (r.shows ? Math.round((a / r.shows) * 100) : 0)
    el.innerHTML = `<div class="sub-h" style="margin:0">Ratings coverage</div>
      <div class="meters"><div class="meter wide${r.missingScores ? '' : ' met'}"><span><b>${n(r.scored)}</b> of ${n(r.shows)} shows have a star score (${pct(r.scored)}%)</span><div class="m"><i style="width:${pct(r.scored)}%"></i></div></div>
      <div class="meter wide${r.missingAges ? '' : ' met'}"><span><b>${n(r.rated)}</b> of ${n(r.shows)} have an age rating (${pct(r.rated)}%)</span><div class="m"><i style="width:${pct(r.rated)}%"></i></div></div></div>
      <div class="dim sm">Asking: ${esc(sources)}. Stars come from IMDb through OMDb first, then TMDB or TVmaze for any show OMDb can’t cover; age ratings come from OMDb or TMDB, so a show stays “Unrated” only when neither knows it. The rest fill in over the next days, at a pace that stays inside OMDb’s daily limit.${!r.omdb.configured && !r.tmdb ? ' <b>Add an OMDb or TMDB key to get age ratings.</b>' : ''}</div>`
  } catch { el.innerHTML = '' }
}
/**
 * TVmaze has no key to show: it is free and answers anyone. What is worth saying is whether it is answering at all, so
 * this line is its whole state -- the last answer, or the exact error -- and the page never pretends there is more.
 */
function tvmazeLine(s) {
  if (!s?.url) return 'Switched off: the base URL is empty, so Flix skips TVmaze altogether.'
  if (s.lastError) return `Not answering: ${s.lastError}${s.lastAt ? ` (${ago(s.lastAt)})` : ''}.`
  if (s.lastOkAt) return `Working: TVmaze last answered ${ago(s.lastOkAt)}.`
  return 'Nothing has asked TVmaze since Flix started, so there is nothing to report yet.'
}

function settingsPanel(data, root) {  let btn = data.btn, qbs = data.qb, tm = data.tmdb, om = data.omdb, os = data.opensubtitles, tc = data.transcode, pc = data.pace
  let tv = data.tvmaze ?? { url: '', defaultUrl: 'https://api.tvmaze.com', lastOkAt: null, lastAt: null, lastError: null }
  const paint = () => keepFocus(root, paintNow)
  // The ratings coverage is asked once a visit, and again only when the OMDb or TMDB key changes. Every save or toggle in
  // this panel redraws it, and each redraw asked the server to count every show again.
  let ratingsAsk = null, ratingsFor = ''
  const ratings = () => {
    const keys = [om.configured, om.hint, om.source, tm.configured, tm.hint, tm.source].join('|')
    if (!ratingsAsk || keys !== ratingsFor) { ratingsFor = keys; const p = ratingsAsk = api('/api/admin/ratings'); p.catch(() => { if (ratingsAsk === p) ratingsAsk = null }) } // a failure is asked again next time
    return ratingsAsk
  }
  const paintNow = () => {
    const state = btn.configured ? `Key set (ends in <code>${esc(btn.hint)}</code>)${btn.source === 'environment' ? ', from the server environment' : ''}` : 'No key set yet'
    root.innerHTML = `<div id="s-btn" class="ssec"><h2 class="stitle2">BroadcasTheNet</h2>
      <p class="dim" style="max-width:66ch">Flix talks to BTN with an API key, not your BTN username and password. Find the key in your BTN profile settings. BTN also only accepts a key from IP addresses you have approved on their site, so approve this server's address there if the test fails.</p>
      <form id="bf" class="person"><div class="dim" id="bs" role="status">${state}</div>
        <div class="row-form"><input class="field" name="key" type="password" placeholder="Paste API key" autocomplete="off" spellcheck="false">
          <button class="btn primary">Save</button><button type="button" class="btn" id="bt" ${btn.configured ? '' : 'disabled'}>Test connection</button>${btn.source === 'settings' ? '<button type="button" class="btn" id="bc">Remove saved key</button>' : ''}</div>
        <div class="dim" id="bm" role="status"></div></form>
      </div><div id="s-ratings" class="ssec"><h2 class="stitle2">OMDb (IMDb ratings)</h2>
      <p class="dim" style="max-width:66ch">Every show's content rating (TV-Y to TV-MA) and IMDb score are looked up automatically, through OMDb, which serves IMDb's data. Get a free key at omdbapi.com (it must be activated from the email they send). Without it Flix falls back to TMDB for the rating, and shows are Unrated when neither knows.</p>
      <form id="of" class="person"><div class="dim">${om.configured ? `Key set (ends in <code>${esc(om.hint)}</code>)${om.source === 'environment' ? ', from the server environment' : ''}` : 'No key set yet'}</div>
        <div class="row-form"><input class="field" name="key" type="password" placeholder="Paste OMDb API key" autocomplete="off" spellcheck="false">
          <button class="btn primary">Save</button><button type="button" class="btn" id="ot" ${om.configured ? '' : 'disabled'}>Test connection</button>${om.source === 'settings' ? '<button type="button" class="btn" id="oc">Remove saved key</button>' : ''}</div>
        <div class="dim" id="om" role="status"></div></form>
      <div class="panel" id="rstat" aria-live="polite"><div class="dim sm">Checking how many shows have ratings…</div></div>
      </div><div id="s-tmdb" class="ssec"><h2 class="stitle2">TMDB (recommended)</h2>
      <p class="dim" style="max-width:66ch">A free TMDB v3 API key tells Flix which service each show is on, its language and season lengths, what is trending, and supplies summaries and artwork. It is also the fallback for content ratings.</p>
      <form id="tf" class="person"><div class="dim">${tm.configured ? `Key set (ends in <code>${esc(tm.hint)}</code>)${tm.source === 'environment' ? ', from the server environment' : ''}` : 'No key set yet'}</div>
        <div class="row-form"><input class="field" name="key" type="password" placeholder="Paste TMDB API key" autocomplete="off" spellcheck="false">
          <button class="btn primary">Save</button><button type="button" class="btn" id="tt" ${tm.configured ? '' : 'disabled'}>Test connection</button>${tm.source === 'settings' ? '<button type="button" class="btn" id="tc">Remove saved key</button>' : ''}</div>
        <div class="dim" id="tm" role="status"></div></form>
      </div><div id="s-tvmaze" class="ssec"><h2 class="stitle2">TVmaze</h2>
      <p class="dim" style="max-width:66ch">TVmaze is free and needs no key: Flix asks it for artwork, episode lists and star ratings with nothing to fill in here. The only key TVmaze sells is for their paid Premium <i>user</i> API, which tracks a personal watchlist, and Flix does not use it.</p>
      <div class="panel" id="tvstat" aria-live="polite"><div class="dim sm">${esc(tvmazeLine(tv))}</div></div>
      <form id="tvf" class="person"><div><label class="dim" for="tvurl">Base URL</label>
        <div class="row-form"><input class="field" id="tvurl" name="url" value="${esc(tv.url)}" placeholder="${esc(tv.defaultUrl)}" autocomplete="off" spellcheck="false" inputmode="url"></div></div>
        <div class="dim sm">Leave it empty to use ${esc(tv.defaultUrl)}.</div>
        <div class="row-form"><button class="btn primary">Save</button><button type="button" class="btn" id="tvt">Test connection</button></div>
        <div class="dim" id="tvm" role="status" style="grid-column:1 / -1"></div></form>
      </div>${playbackSection(tc)}${paceSection(pc)}<div id="s-qb" class="ssec"><h2 class="stitle2">qBittorrent</h2>
      <p class="dim" style="max-width:66ch">qBittorrent is the download engine. Use the address and web-UI login you set up in qBittorrent. Leave the password blank to keep the current one.</p>
      <form id="qf" class="person"><div class="dim">${qbs.passwordSet ? 'Password set' : 'No password set'}${qbs.source === 'environment' ? ', using the server environment' : ''}</div>
        <div class="row-form"><input class="field" name="url" value="${esc(qbs.url)}" placeholder="http://127.0.0.1:8080" autocomplete="off" required>
          <input class="field" name="user" value="${esc(qbs.user)}" placeholder="Username" autocomplete="off" required>
          <input class="field" name="pass" type="password" placeholder="${qbs.passwordSet ? 'Password (unchanged)' : 'Password'}" autocomplete="new-password"></div>
        <div class="row-form"><button class="btn primary">Save</button><button type="button" class="btn" id="qt">Test connection</button>${qbs.source === 'settings' ? '<button type="button" class="btn" id="qc">Use server environment</button>' : ''}</div>
        <div class="dim" id="qm" role="status"></div></form>
      </div><div id="s-subs" class="ssec"><h2 class="stitle2">Subtitles (OpenSubtitles)</h2>
      <p class="dim" style="max-width:66ch">When an episode has no English subtitles of its own, CC fetches one from OpenSubtitles. Get a free API key at opensubtitles.com (Profile → API consumers). Without it only the episode's own subtitles are shown.</p>
      <form id="osf" class="person"><div class="dim">${os.configured ? `Key set (ends in <code>${esc(os.hint)}</code>)${os.source === 'environment' ? ', from the server environment' : ''}` : 'No key set yet'}</div>
        <div class="row-form"><input class="field" name="key" type="password" placeholder="Paste OpenSubtitles API key" autocomplete="off" spellcheck="false">
          <button class="btn primary">Save</button><button type="button" class="btn" id="ost" ${os.configured ? '' : 'disabled'}>Test connection</button>${os.source === 'settings' ? '<button type="button" class="btn" id="osc">Remove saved key</button>' : ''}</div>
        <div class="dim" id="osm" role="status"></div></form></div>`
    wire()
  }
  const wire = () => {
    ratingStatus($('#rstat'), ratings)
    const pmsg = (t) => { const el = $('#tm2'); if (el) el.textContent = t }
    const ps = $('#tprofile')
    if (ps) ps.onchange = async () => {
      const d = ps.selectedOptions[0]?.dataset.d; if (d) $('#tprofd').textContent = d[0].toUpperCase() + d.slice(1) + '.'
      pmsg('Saving…')
      try { tc = (await api('/api/admin/settings/transcode', { profile: ps.value }, 'PUT')).transcode; paint(); $('#tm2').textContent = 'Saved. Takes effect from the next thing you play.' } catch (err) { pmsg(err.message) }
    }
    const nv = $('#tnever')
    if (nv) nv.onchange = async () => {
      const off = nv.checked
      pmsg('Saving…')
      try {
        tc = (await api('/api/admin/settings/transcode', { mode: off ? 'off' : 'auto' }, 'PUT')).transcode; paint()
        $('#tm2').textContent = off ? 'Saved. Only copies that play as they are are downloaded from now on.' : 'Saved. Any copy may be downloaded; one that needs it is converted on this box.'
      } catch (err) { pmsg(err.message) }
    }
    const pcm = (t) => { const el = $('#pcm'); if (el) el.textContent = t }
    const savePace = async (body, done) => {
      pcm('Saving…')
      try { pc = (await api('/api/admin/settings/pace', body, 'PUT')).pace; paint(); pcm(done) } catch (err) { pcm(err.message) }
    }
    const pon = $('#pcon')
    if (pon) pon.onchange = () => savePace({ enabled: pon.checked }, pon.checked ? 'Saved. Downloads slow down while you watch.' : 'Saved. Downloads keep their full speed while you watch.')
    const psv = $('#pcsave')
    if (psv) psv.onclick = () => savePace({ capKbps: Number($('#pccap').value) }, 'Saved. Takes effect the next time something plays.')
    const hw = $('#thw')
    if (hw) hw.onchange = async () => {
      const on = hw.checked
      pmsg('Saving…')
      try {
        tc = (await api('/api/admin/settings/transcode', { hardware: on }, 'PUT')).transcode; paint()
        $('#tm2').textContent = on ? 'Saved. The GPU is tried from the next thing you play.' : 'Saved. Conversions run on the CPU from the next thing you play.'
      } catch (err) { pmsg(err.message) }
    }
    // Measure again rather than trust the answer from startup: the driver, or the container's devices, may have changed.
    const tr = $('#trest')
    if (tr) tr.onclick = async () => {
      pmsg('Testing the encoder…')
      try {
        const r = await api('/api/admin/settings/transcode/test', {})
        if (r.transcode) tc = r.transcode
        paint()
        $('#tm2').textContent = r.hardware ? `The GPU's encoder works: ${r.encoder}.` : 'No GPU encoder opened a session, so the CPU is used.'
      } catch (err) { pmsg(err.message) }
    }
    const msg = (t) => { $('#bm').textContent = t }
    $('#bf').onsubmit = async (e) => {
      e.preventDefault(); const key = new FormData(e.target).get('key').trim()
      if (!key) return msg('Paste a key first.')
      try { btn = (await api('/api/admin/settings/btn', { apiKey: key }, 'PUT')).btn; paint(); msg('Saved. Use Test connection to check it.') } catch (err) { msg(err.message) }
    }
    $('#bt').onclick = async () => {
      msg('Testing…')
      try { const r = await api('/api/admin/settings/btn/test', {}); msg(r.username ? `Connected as ${r.username}.` : 'Connected.') } catch (err) { msg(err.message) }
    }
    const omsg = (t) => { $('#om').textContent = t }
    $('#of').onsubmit = async (e) => {
      e.preventDefault(); const key = new FormData(e.target).get('key').trim()
      if (!key) return omsg('Paste a key first.')
      try { om = (await api('/api/admin/settings/omdb', { apiKey: key }, 'PUT')).omdb; paint(); $('#om').textContent = 'Saved. Use Test connection to check it.' } catch (err) { omsg(err.message) }
    }
    $('#ot').onclick = async () => {
      omsg('Testing…')
      try { await api('/api/admin/settings/omdb/test', {}); omsg('OMDb accepted the key.') } catch (err) { omsg(err.message) }
    }
    const oc = $('#oc')
    if (oc) oc.onclick = async () => {
      if (oc.dataset.sure !== '1') { oc.dataset.sure = '1'; oc.textContent = 'Tap again to remove'; setTimeout(() => { oc.dataset.sure = ''; oc.textContent = 'Remove saved key' }, 4000); return }
      try { om = (await api('/api/admin/settings/omdb', { apiKey: '' }, 'PUT')).omdb; paint() } catch (err) { omsg(err.message) }
    }
    const tmsg = (t) => { $('#tm').textContent = t }
    $('#tf').onsubmit = async (e) => {
      e.preventDefault(); const key = new FormData(e.target).get('key').trim()
      if (!key) return tmsg('Paste a key first.')
      try { tm = (await api('/api/admin/settings/tmdb', { apiKey: key }, 'PUT')).tmdb; paint(); $('#tm').textContent = 'Saved. Use Test connection to check it.' } catch (err) { tmsg(err.message) }
    }
    $('#tt').onclick = async () => {
      tmsg('Testing…')
      try { await api('/api/admin/settings/tmdb/test', {}); tmsg('TMDB accepted the key.') } catch (err) { tmsg(err.message) }
    }
    // Not called tc: that name is the transcode settings above, which the Playback controls assign to. With a const of the
    // same name here, changing the quality or the "only copies that play as they are" box saved and then failed with
    // "Assignment to constant variable", leaving the page out of date.
    const tcb = $('#tc')
    if (tcb) tcb.onclick = async () => {
      if (tcb.dataset.sure !== '1') { tcb.dataset.sure = '1'; tcb.textContent = 'Tap again to remove'; setTimeout(() => { tcb.dataset.sure = ''; tcb.textContent = 'Remove saved key' }, 4000); return }
      try { tm = (await api('/api/admin/settings/tmdb', { apiKey: '' }, 'PUT')).tmdb; paint() } catch (err) { tmsg(err.message) }
    }
    /* TVmaze: no key, so the form is the base URL and the two things worth doing are saving it and asking it something. */
    const tvmsg = (t) => { const el = $('#tvm'); if (el) el.textContent = t }
    const tvstat = () => { const el = $('#tvstat'); if (el) el.innerHTML = `<div class="dim sm">${esc(tvmazeLine(tv))}</div>` }
    $('#tvf').onsubmit = async (e) => {
      e.preventDefault(); const url = String(new FormData(e.target).get('url') ?? '').trim()
      try {
        tv = (await api('/api/admin/settings/tvmaze', { url }, 'PUT')).tvmaze
        paint(); tvmsg(url ? 'Saved. Use Test connection to check it.' : `Back to the default, ${tv.defaultUrl}.`)
      } catch (err) { tvmsg(err.message) }
    }
    $('#tvt').onclick = async () => {
      tvmsg('Asking TVmaze…')
      try {
        const r = await api('/api/admin/settings/tvmaze/test', {})
        tv = r.tvmaze
        tvstat(); tvmsg(r.name ? `TVmaze answered with “${r.name}”.` : 'TVmaze answered, though without a show name.')
      } catch (err) {
        tvmsg(err.message)
        // The failed try is itself the news: refetch so the status line shows the error the server just recorded.
        const s = await api('/api/admin/settings').catch(() => null)
        if (s?.tvmaze) { tv = s.tvmaze; tvstat() }
      }
    }
    const qmsg = (t) => { $('#qm').textContent = t }
    $('#qf').onsubmit = async (e) => {
      e.preventDefault(); const f = new FormData(e.target)
      try { qbs = (await api('/api/admin/settings/qb', { url: f.get('url'), user: f.get('user'), password: f.get('pass') }, 'PUT')).qb; paint(); $('#qm').textContent = 'Saved. Use Test connection to check it.' } catch (err) { qmsg(err.message) }
    }
    $('#qt').onclick = async () => {
      qmsg('Testing…')
      try { const r = await api('/api/admin/settings/qb/test', {}); qmsg(`Connected to qBittorrent ${r.version}.`) } catch (err) { qmsg(err.message) }
    }
    const qc = $('#qc')
    if (qc) qc.onclick = async () => {
      try { qbs = (await api('/api/admin/settings/qb', { reset: true }, 'PUT')).qb; paint() } catch (err) { qmsg(err.message) }
    }
    const smsg = (t) => { $('#osm').textContent = t }
    $('#osf').onsubmit = async (e) => {
      e.preventDefault(); const key = new FormData(e.target).get('key').trim()
      if (!key) return smsg('Paste a key first.')
      try { os = (await api('/api/admin/settings/opensubtitles', { apiKey: key }, 'PUT')).opensubtitles; paint(); $('#osm').textContent = 'Saved. Use Test connection to check it.' } catch (err) { smsg(err.message) }
    }
    $('#ost').onclick = async () => {
      smsg('Testing…')
      try { await api('/api/admin/settings/opensubtitles/test', {}); smsg('OpenSubtitles accepted the key.') } catch (err) { smsg(err.message) }
    }
    const sc = $('#osc')
    if (sc) sc.onclick = async () => {
      if (sc.dataset.sure !== '1') { sc.dataset.sure = '1'; sc.textContent = 'Tap again to remove'; setTimeout(() => { sc.dataset.sure = ''; sc.textContent = 'Remove saved key' }, 4000); return }
      try { os = (await api('/api/admin/settings/opensubtitles', { apiKey: '' }, 'PUT')).opensubtitles; paint() } catch (err) { smsg(err.message) }
    }
    const bc = $('#bc')
    if (bc) bc.onclick = async () => {
      if (bc.dataset.sure !== '1') { bc.dataset.sure = '1'; bc.textContent = 'Tap again to remove'; setTimeout(() => { bc.dataset.sure = ''; bc.textContent = 'Remove saved key' }, 4000); return }
      try { btn = (await api('/api/admin/settings/btn', { apiKey: '' }, 'PUT')).btn; paint() } catch (err) { msg(err.message) }
    }
  }
  paint()
}

/* ---------- downloads (watch without a connection) ---------- */
const mb = (n) => (n >= GIB ? (n / GIB).toFixed(1) + ' GB' : Math.max(1, Math.round(n / 1048576)) + ' MB')

/** Your own account: your colour, the name, the password. Each part saves on its own. */
function profileView() {
  return () => {
    app.innerHTML = `<div class="pad page-top prof"><h1 class="stitle">Profile</h1>
      <p class="dim" style="margin:4px 0 20px">Everything here is yours alone on this Flix.</p>
      <h2 class="sec" style="margin-top:0">Your colour</h2>
      <div class="avgrid">${AVATARS.map((id) => `<button class="avpick" data-av="${id}" aria-pressed="${avKey(me.avatar, me.name) === id}" aria-label="${AV_TONES[id][0]}" title="${AV_TONES[id][0]}">${avMark(id, me.name)}</button>`).join('')}</div>
      <p class="dim" id="avmsg" style="margin:8px 0 0;font-size:14px">Your initial, in the colour you pick, is how you appear beside your name and on “Who’s watching?”.</p>
      <h2 class="sec">On this device</h2>
      <label class="prefrow"><input type="checkbox" id="pprev"${previewsOn() ? ' checked' : ''}><span><b>Play trailer previews</b><span class="dim"> on the Home billboard, and when you press and hold a show. They are streamed from YouTube, so turn this off to keep Flix from contacting it.</span></span></label>
      <label class="prefrow"><input type="checkbox" id="psting"${store.get('sting', true) !== false ? ' checked' : ''}><span><b>Play the Flix sound</b><span class="dim"> when an episode opens.</span></span></label>
      <div class="prefrow cue-pref"><span><b>Caption size</b><span class="dim">For subtitles on ${{ tv: 'TVs', phone: 'phones and tablets', computer: 'computers', car: 'the car' }[PLATFORM]}, wherever you sign in. Each kind of screen keeps its own.</span>
        <span class="pills cue-pick" role="radiogroup" aria-label="Caption size">${CUE_SIZES.map(([k, l]) => `<button type="button" class="pill" role="radio" data-cue="${k}" aria-checked="${cueSize() === k}" aria-selected="${cueSize() === k}">${l}</button>`).join('')}</span>
        <span class="cue-sample" aria-hidden="true"><span>This is how captions will look.</span></span></span></div>
      ${(() => { const n = Object.values(store.get('autoskip', {})).filter((x) => x === 1).length; return n ? `<div class="prefrow" id="pautoskip"><span><b>Skipping intros</b><span class="dim"> automatically for ${n} show${n === 1 ? '' : 's'} on this device.</span></span><button class="btn" id="pautostop" type="button">Stop</button></div>` : '' })()}
      <h2 class="sec">Name</h2>
      <form id="nform" class="pform"><input class="field" name="name" value="${esc(me.name)}" autocomplete="username" maxlength="32" required><button class="btn">Save name</button><div class="err" id="nerr" role="alert"></div></form>
      <h2 class="sec">Password</h2>
      <form id="pform" class="pform">${me.hasPassword === false ? '' : '<input class="field" name="current" type="password" placeholder="Current password" autocomplete="current-password" required>'}<input class="field" name="next" type="password" placeholder="New password (8+ characters)" autocomplete="new-password" required><button class="btn">Change password</button><div class="err" id="perr" role="alert"></div><p class="dim" style="font-size:14px;margin:2px 0 0">Changing it signs out every other device.</p></form></div>`

    $('#pprev').onchange = (e) => store.set('previews', e.target.checked)
    $('#psting').onchange = (e) => store.set('sting', e.target.checked)
    app.querySelectorAll('.cue-pick .pill').forEach((b) => b.onclick = () => {
      const was = cueSize(), v = b.dataset.cue
      const mark = (k) => app.querySelectorAll('.cue-pick .pill').forEach((x) => { const on = x.dataset.cue === k; x.setAttribute('aria-checked', String(on)); x.setAttribute('aria-selected', String(on)) })
      me = { ...me, prefs: { ...me.prefs, [cueKey]: v } }; applyCueSize(); mark(v)
      api('/api/me', { prefs: { [cueKey]: v } }, 'PATCH').then((r) => { if (r?.user) me = r.user }).catch((e) => {
        me = { ...me, prefs: { ...me.prefs, [cueKey]: was } }; applyCueSize(); mark(was)
      })
    })
    // Stop always skipping: every show goes back to the button (and may be offered "always skip" again later).
    if ($('#pautostop')) $('#pautostop').onclick = () => { const a = store.get('autoskip', {}); for (const k of Object.keys(a)) if (a[k] === 1) delete a[k]; store.set('autoskip', a); store.set('skipruns', {}); $('#pautoskip')?.remove() }
    // Save name is only offered once the name is actually different.
    const nIn = $('#nform input[name=name]'), nBtn = $('#nform button')
    const nSync = () => { nBtn.disabled = !nIn.value.trim() || nIn.value.trim() === me.name }
    nIn.addEventListener('input', nSync); nSync()
    const setMsg = (el, text, bad) => { el.textContent = text; el.classList.toggle('ok', !bad) }
    app.querySelectorAll('.avpick').forEach((b) => b.onclick = async () => {
      const before = me.avatar
      const msg = $('#avmsg')
      b.disabled = true
      try {
        me = (await api('/api/me', { avatar: b.dataset.av }, 'PATCH')).user; syncProfileAvatar()
        app.querySelectorAll('.avpick').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.av === me.avatar)))
        renderTop()
        setMsg(msg, 'Saved.')
      } catch (e) { me.avatar = before; setMsg(msg, e.message, true) } finally { b.disabled = false }
    })
    $('#nform').onsubmit = async (e) => {
      e.preventDefault()
      const err = $('#nerr'); err.textContent = ''
      const name = new FormData(e.target).get('name')
      try {
        const r = await api('/api/me', { name }, 'PATCH')
        const old = me.name; me = r.user
        rememberProfile(old)
        renderTop()
        err.textContent = 'Name saved.'; err.classList.add('ok'); nSync()
      } catch (ex) { err.textContent = ex.message; err.classList.remove('ok') }
    }
    $('#pform').onsubmit = async (e) => {
      e.preventDefault()
      const err = $('#perr'); err.textContent = ''
      const f = new FormData(e.target)
      try {
        await api('/api/me', { currentPassword: f.get('current'), newPassword: f.get('next') }, 'PATCH')
        e.target.reset(); me.hasPassword = true
        err.textContent = 'Password changed. Stay signed in here.'; err.classList.add('ok')
      } catch (ex) { err.textContent = ex.message; err.classList.remove('ok') }
    }
  }
}

/** Episodes saved on this device. With no connection this is the whole app: `offline` swaps the top bar for a notice.
    Only what is already on the device is listed: an episode still on its way shows its progress on its show's page, and
    turns up here once all of it is saved. */
async function downloadsView(offline = false) {
  const items = await dl.list()
  const space = await dl.usage()
  return () => {
    let alive = true
    const paint = async (list) => {
      const bySeries = new Map()
      for (const m of list) { if (!bySeries.has(m.seriesId)) bySeries.set(m.seriesId, { name: m.seriesName, eps: [] }); bySeries.get(m.seriesId).eps.push(m) }
      app.innerHTML = `<div class="pad page-top"><h1 class="stitle">Saved on this device</h1>
        <p class="dim" style="margin:4px 0 18px">${offline ? 'Flix can’t be reached, so this is what is saved on this device.' : 'In 1080p or lower, to watch without a connection.'}${space && list.length ? ` Using ${mb(space.used)}.` : ''}</p>
        ${offline ? '<div class="notice" role="status">You’re offline. <button class="btn" id="rt" style="margin-left:8px;padding:6px 14px">Try to reconnect</button></div>' : ''}
        ${list.length ? [...bySeries.values()].map((g) => `<h2 class="sec">${esc(g.name || 'Show')}</h2><div class="eps">${g.eps.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true })).map((m) => `
          <div class="ep dl-item" data-id="${esc(m.id)}" role="button" tabindex="0"><span class="thumb"><img class="fade" src="${dl.imgUrl(m.id)}" alt="" onload="this.classList.add('in')" onerror="this.remove()"><span class="play">${I.play}</span>${m.position > 30 && !m.watched ? `<span class="bar"><b style="width:${pct(m.position, m.duration)}%"></b></span>` : ''}</span>
            <span class="etxt"><span class="en">${esc(epName(m.label))}${m.episodeTitle ? ' · ' + esc(m.episodeTitle) : ''}</span><span class="es">${mb(m.size)} · 1080p or lower${m.watched ? ' · Watched' : ''}</span></span>
            <span class="eside"><button class="btn dl-rm" data-id="${esc(m.id)}" aria-label="Delete from this device">Delete</button></span></div>`).join('')}</div>`).join('')
          : `<div class="empty fill">Nothing is saved on this device yet.<br><span class="dim" style="font-size:14px">Open a show and tap the ${I.phoneDl.replace('<svg', '<svg class="inl"')} next to an episode to watch it without a connection.${dl.active.size ? ` ${dl.active.size === 1 ? 'One episode is' : dl.active.size + ' episodes are'} on the way.` : ''}</span></div>`}</div>`
      app.querySelectorAll('.dl-item').forEach((el) => {
        const open = () => go('#/offplay/' + el.dataset.id)
        el.onclick = open; el.onkeydown = (e) => { if (e.key === 'Enter' && e.target === el) open() }
      })
      app.querySelectorAll('.dl-rm').forEach((b) => b.onclick = async (e) => {
        e.stopPropagation()
        // A second press confirms. The browser's own confirm() box is unreliable on a television (some WebViews never draw
        // it, and a remote cannot always reach its buttons), so the button itself asks and goes back after a few seconds.
        if (b.dataset.armed !== '1') {
          b.dataset.armed = '1'; b.textContent = 'Press again to delete'; b.classList.add('danger')
          setTimeout(() => { if (b.isConnected) { b.dataset.armed = ''; b.textContent = 'Delete'; b.classList.remove('danger') } }, 4000)
          return
        }
        const rows = [...app.querySelectorAll('.dl-item')], at = rows.indexOf(b.closest('.dl-item'))
        await dl.remove(b.dataset.id); if (alive) { await paint(await dl.list()); if (isTv) (app.querySelectorAll('.dl-item')[Math.min(at, app.querySelectorAll('.dl-item').length - 1)] || $('.stitle'))?.focus?.({ preventScroll: true }) }
      })
      const rt = $('#rt'); if (rt) rt.onclick = () => route()
    }
    top.hidden = offline || !me
    paint(items)
    if (isTv) (app.querySelector('.dl-item') || $('#rt'))?.focus({ preventScroll: true }) // something for a remote to start from
    // Progress ticks come often; the page only changes when an episode lands (or one more starts or stops), so storage is
    // read again only then.
    let seen = items.map((m) => m.id).join() + '|' + dl.active.size, size = dl.active.size
    const on = async (ev) => {
      if (!alive || (ev?.detail?.done === undefined && dl.active.size === size)) return
      size = dl.active.size
      const list = await dl.list(), key = list.map((m) => m.id).join() + '|' + dl.active.size
      if (key !== seen && alive) { seen = key; paint(list) }
    }
    addEventListener('flix-dl', on)
    cleanup = () => { alive = false; removeEventListener('flix-dl', on); top.hidden = !me }
  }
}

/** Plays a saved episode straight from this device's storage, so it works with no connection at all. */
async function offlinePlayView(id) {
  const m = await dl.get(id)
  return () => {
    if (!m) { go('#/downloads'); return }
    top.hidden = true
    app.innerHTML = `<div class="player" id="pl"><div class="p-top"><a class="icon-btn" href="#/downloads" aria-label="Back">${I.back}</a><div class="p-title"><b>${esc(m.seriesName || '')}</b><span>${esc(epName(m.label))}${m.episodeTitle ? ' · ' + esc(m.episodeTitle) : ''}</span></div></div>
      <div id="vw"><video controls autoplay playsinline poster="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==">${m.subs.map((t, i) => `<track kind="${t.forced ? 'forced' : 'subtitles'}" src="${esc(t.url)}" srclang="${esc(t.lang === 'und' ? 'en' : t.lang.slice(0, 2))}" label="${esc(t.label)}"${i === 0 ? ' default' : ''}>`).join('')}</video></div></div>`
    const pl = $('#pl'), v = $('video')
    v.querySelectorAll('track').forEach(liftCues)
    let idleT = null, last = 0
    const wake = () => { pl.classList.remove('idle'); clearTimeout(idleT); idleT = setTimeout(() => { if (!v.paused) pl.classList.add('idle') }, 3000) }
    pl.addEventListener('mousemove', wake); pl.addEventListener('touchstart', wake, { passive: true }); wake()
    v.src = dl.videoUrl(id)
    if (m.position > 5) v.addEventListener('loadedmetadata', () => { v.currentTime = m.position }, { once: true })
    const save = (ended) => dl.saveProgress(id, v.currentTime, v.duration || m.duration, ended).then(() => syncDownloads()).catch(() => {})
    // Played to the end: that is the last word. The write on the way out (cleanup, below) used to land after it with the
    // position at the very end, so the episode reopened there and ended at once.
    let finished = false
    v.ontimeupdate = () => { if (!finished && Date.now() - last > 10000) { last = Date.now(); save(false) } }
    v.onpause = () => { if (!finished && !v.ended) save(false) }
    v.onended = () => { finished = true; save(true); go('#/downloads') }
    v.onerror = () => { app.innerHTML = `<div class="pad page-msg"><div class="empty err">This download can’t be played any more. Delete it and download it again.<br><br><a class="btn" href="#/downloads">Back</a></div></div>` }
    // The remote works the saved episode the way it works the streamed one: back leaves, left and right skip ten seconds,
    // OK and the media keys play and pause.
    const key = (e) => {
      const k = e.key
      if (k === 'Escape' || k === 'BrowserBack' || k === 'GoBack') { e.preventDefault(); go('#/downloads') }
      else if (k === 'ArrowLeft' || k === 'MediaRewind') { e.preventDefault(); v.currentTime = Math.max(0, v.currentTime - 10) }
      else if (k === 'ArrowRight' || k === 'MediaFastForward') { e.preventDefault(); v.currentTime = Math.min(v.duration || 1e9, v.currentTime + 10) }
      else if (k === ' ' || k === 'Enter' || k === 'MediaPlayPause') { if (e.target.closest?.('a, button')) return; e.preventDefault(); v.paused ? v.play() : v.pause() }
      else if (k === 'MediaPlay') v.play()
      else if (k === 'MediaPause') v.pause()
      wake()
    }
    addEventListener('keydown', key)
    cleanup = () => { clearTimeout(idleT); removeEventListener('keydown', key); if (v.currentTime && !finished && !v.ended) dl.saveProgress(id, v.currentTime, v.duration || m.duration, false).catch(() => {}); top.hidden = !me; if (document.fullscreenElement) document.exitFullscreen?.() }
  }
}

/** What was watched offline goes to the server once it can be reached, so "Continue watching" and "watched" stay right on every device. */
function syncDownloads() {
  // Nothing to do on a device that keeps nothing (a TV), or with no connection: the online event below tries then.
  if (!canDownload || navigator.onLine === false) return Promise.resolve()
  return dl.syncPending((m) => api('/api/progress', { torrentId: m.torrentId, fileIndex: m.fileIndex, position: m.pending.position, duration: m.pending.duration, ended: m.pending.ended }))
}
addEventListener('online', () => syncDownloads().catch(() => {}))

/** The last route ended without reaching the server, and how many tries in a row have (reset once it answers, see route). */
let wasOffline = false, offlineTries = 0
const OFFLINE_WAITS = [5, 10, 20, 30]
/** Shown when Flix can't be reached, instead of a blank page. Retries by itself. */
function offlineView(why, isGate) {
  const admin = `https://${location.hostname}/`
  top.hidden = true
  // The retry runs again every few seconds. Drawing the whole card each time replayed its entrance and dropped the
  // highlight, so a second look at the same problem only updates the words and the countdown.
  const same = $('.auth[data-offline]')?.dataset.offline === (isGate ? 'gate' : 'down')
  if (same) $('#owhy').textContent = why
  else {
    app.innerHTML = `<div class="auth-wrap"><div class="auth" role="alert" data-offline="${isGate ? 'gate' : 'down'}"><div class="brand">${I.logo}<span>Flix</span></div>
    <h1 style="text-align:center">${isGate ? 'Umbrel signed you out' : 'Can’t reach Flix'}</h1>
    <p class="dim" style="text-align:center;margin:0">${isGate
      ? 'Flix is installed behind Umbrel’s own login. Sign in to Umbrel, then open Flix again.'
      : 'The Flix server isn’t answering. Check that the Flix app is running in Umbrel, and that this device is online.'}</p>
    <p class="dim" style="text-align:center;margin:0;font-size:13px" id="owhy">${esc(why)}</p>
    ${isGate ? `<a class="btn primary" style="width:100%;display:block;text-align:center;box-sizing:border-box" href="${esc(admin)}">Sign in to Umbrel</a><div style="height:8px"></div>` : ''}
    <button class="btn${isGate ? '' : ' primary'}" id="rt" style="width:100%">Try again</button><div class="dim" style="text-align:center;font-size:13px" id="ocd" aria-live="off"></div></div></div>`
    // A remote starts on the button that does something.
    if (isTv) (isGate ? $('.auth a.btn') : $('#rt'))?.focus({ preventScroll: true })
  }
  $('#rt').onclick = () => route()
  // Counts down to the next try instead of saying "retrying" for ever, so it is plain that something is still happening.
  // Further apart the longer the server stays away (5, 10, 20, then every 30 s): each try is a round of failing requests.
  let left = isGate ? 15 : OFFLINE_WAITS[Math.min(offlineTries++, OFFLINE_WAITS.length - 1)]
  clearTimeout(retryT)
  const tick = () => {
    const el = $('#ocd'); if (el) el.textContent = left > 0 ? `Trying again in ${left}s` : 'Trying now…'
    if (left-- <= 0) return route()
    retryT = setTimeout(tick, 1000)
  }
  tick()
}

/** Admins see a red/amber strip on any page when something needs attention (BTN refused us, disk full, engine down). */
// A dismissed strip stays dismissed (across reloads) until its situation changes: once the issue is gone from the health report
// its key is forgotten, so the same problem coming back weeks later is a new strip. Kept per device, which is what a dismiss is.
const HB_KEY = 'flix.hb.dismissed'
const HB_LOW = 'Storage almost full'
const hbKey = (i) => `${i.level}|${i.title}${i.variant ? '|' + i.variant : ''}`
function hbDismissed() { try { return new Set(JSON.parse(localStorage.getItem(HB_KEY) || '[]')) } catch { return new Set() } }
function hbSave(s) { try { localStorage.setItem(HB_KEY, JSON.stringify([...s])) } catch {} }
/** Is there anything "Remove all Watched+Seeded" would actually take? The same test as the bulk button on the Torrents page. */
// Kept for ten minutes: /api/admin/downloads asks the engine about every torrent, too much to repeat on each minute's refresh.
let hbCan = null
async function hbRemovable(fresh) {
  if (!fresh && hbCan && Date.now() - hbCan.at < 600_000) return hbCan.v
  const d = await api('/api/admin/downloads').catch(() => null)
  if (!d) return null
  hbCan = { at: Date.now(), v: hbHasRemovable(d) }
  return hbCan.v
}
function hbHasRemovable(d) {
  return d.downloads.some((x) => x.state === 'active' && !x.missing && x.series_id != null && ((x.packWatched?.length ?? 0) > 0 || ((x.left ?? 0) === 0 && x.seedMet && !(x.notWatched?.length) && !(x.watching?.length))))
}

let hbTimer = 0, hbRun = 0
/** The last health report and when it came: coming back to Home within the minute draws the strip from it. */
let hbLast = null
const hbHome = () => location.hash === '#/' || location.hash === '' || location.hash === '#'
/** Off Home: no strip, and no checks (each is two qBittorrent calls and a disk check on the box) until Home is back. */
function hbStop() { clearTimeout(hbTimer); hbRun++; healthBanner.stale = false; document.getElementById('hb')?.remove() }
/** Draws (or clears) the strip from a fresh health report. A strip that has not changed is left alone, so the minute-by-minute
    refresh never flickers; one that has is replaced. `after` re-checks once after that many ms (a removal frees space a little
    after it is asked for, while the download engine deletes the files). `reuse` takes a report under a minute old instead of
    asking again (a page change back to Home). */
async function healthBanner(after, reuse) {
  clearTimeout(hbTimer)
  const run = ++hbRun
  // Keep the numbers current while the strip is up (not during an episode, nor off Home: coming back runs this again): it
  // used to show the free space from whenever the page was opened.
  hbTimer = setTimeout(() => { if ($('.player') || !hbHome()) return; if (document.visibilityState === 'visible') healthBanner().catch(() => {}); else healthBanner.stale = true }, after ?? 60_000)
  const h = reuse && hbLast && Date.now() - hbLast.at < 60_000 ? hbLast.h : await api('/api/admin/health').catch(() => null)
  if (h && h !== hbLast?.h) hbLast = { h, at: Date.now() }
  // banner === false: Settings-only issues (reported problems) never get a strip over the page.
  const issues = (h?.issues ?? []).filter((i) => i.level !== 'info' && i.banner !== false).map((i) => ({ ...i }))
  const low = issues.find((i) => i.title === HB_LOW)
  if (low) {
    // Sized the way the Torrents page sizes them, so the two never disagree about what is left.
    if (low.total) low.detail = `${gb(low.free)} (${Math.round((low.free / low.total) * 100)}%) left. Free up space on the Torrents page.`
    const can = await hbRemovable()
    if (can === false) Object.assign(low, { variant: 'none', title: 'Storage is getting low', detail: `${low.total ? gb(low.free) + ' left. ' : ''}No watched and seeded shows found.` })
    else low.variant = 'free' // something to remove, or the list could not be read: offer the button as before
  }
  if (run !== hbRun) return // a newer check started meanwhile; it draws
  const seen = hbDismissed()
  if (h) {
    // Forget dismissals for anything that is no longer happening, so it can be shown again if it comes back.
    const live = new Set(issues.map(hbKey))
    const kept = new Set([...seen].filter((k) => live.has(k)))
    if (kept.size !== seen.size) hbSave(kept)
  }
  const old = document.getElementById('hb')
  if (!h && old) return // could not ask: keep what is up rather than blanking it
  const bad = issues.filter((i) => !seen.has(hbKey(i)))
  // Home only, and only at the very top of it: the strip scrolls away with the page instead of following it down.
  if (!bad.length || $('.player') || !hbHome()) { old?.remove(); return }
  const first = bad[0]
  const more = bad.length > 1 ? ` <span class="hbmore" title="${esc(bad.slice(1).map((i) => i.title).join('\n'))}">(+${bad.length - 1} more: ${esc(bad.slice(1).map((i) => i.title).join(', '))})</span>` : ''
  const text = `<b>${esc(first.title)}</b> <span class="hbd">${esc(first.detail)}</span>${more}`
  // The low-space strip is not a link: its only actions are the button and the dismiss.
  const isLow = first.variant != null
  const html = `${isLow ? `<div class="hbmain">${text}</div>` : `<a class="hbmain" href="${esc(first.link || '#/settings')}">${text}</a>`}${first.variant === 'free' ? '<button type="button" class="hbfree"><span class="hbf-l">Remove all Watched+Seeded</span><span class="hbf-s">Free up space</span></button>' : ''}<button type="button" class="hbx" aria-label="Dismiss" title="Dismiss">&times;</button>`
  const cls = 'hbanner ' + first.level
  if (old && old.dataset.html === html && old.className === cls && old.parentNode === app) return
  const el = document.createElement('div')
  el.id = 'hb'; el.className = cls; el.dataset.html = html
  el.innerHTML = html
  // The low-space strip can clear itself: every episode everybody has finished and that has done its seeding, across every
  // show. The seeding gate is the server's (the same rule as Remove beside a show), so this button never deletes more.
  el.querySelector('.hbfree')?.addEventListener('click', async (e) => {
    const b = e.currentTarget
    b.disabled = true; b.textContent = 'Removing…'
    try {
      const r = await api('/api/admin/downloads/remove-watched-seeded', {})
      flashNote(`Removed ${r.removed} watched episode${r.removed === 1 ? '' : 's'}, ${gb(r.freed)} freed${r.failed.length ? `; ${r.failed.length} could not go` : ''}`)
      el.remove()
      // The engine deletes the files in the background, so the disk is read again once it has had a moment.
      hbCan = null
      healthBanner(4000).catch(() => {})
    } catch (err) {
      b.disabled = false; b.innerHTML = '<span class="hbf-l">Remove all Watched+Seeded</span><span class="hbf-s">Free up space</span>'
      flashNote(err.message)
    }
  })
  el.querySelector('.hbx').addEventListener('click', () => {
    const s = hbDismissed()
    for (const i of bad) s.add(hbKey(i))
    hbSave(s)
    el.remove()
  })
  if (old) old.replaceWith(el); else app.prepend(el)
}
// Back on a tab that sat hidden past a refresh: check now rather than show what it said then.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && healthBanner.stale) { healthBanner.stale = false; if (hbHome()) healthBanner().catch(() => {}) } })

/* ---------- TVs and keyboards: arrow keys move between things, Back goes back ---------- */
// A text field is a stop like any other: without it here a remote can never reach the search bar, which is what made
// the search field impossible to select on a Google TV.
const FOCUSABLE = 'a[href], button:not([disabled]), [tabindex="0"], .tile, input:not([disabled]), textarea:not([disabled]), select:not([disabled])'

/** One metrics pass for a whole press: every stop with its rect read once, and no computed style per element (a remote's
    press used to rebuild this list, read getComputedStyle on every candidate and measure each of them twice -- on a rail
    of 200 posters that is a style recalc and 400 layout reads before the highlight has moved). checkVisibility answers
    "is this drawn" on its own, and the offsetParent test is the fallback for a WebView that has never had it. */
/** The column a stop counts as being in. A poster's is its middle; a wide thing (an episode row, a search box) is in a column near its
    left edge, because the middle of a row 1,200 pixels wide is not a place anyone is pointing at, and carrying that column up and
    down sent the highlight to whichever button happened to sit under it. */
const colOf = (r) => r.left + Math.min(r.width / 2, 120)
function focusStops(rail = null) {
  const out = []
  // A rail wholly above the screen or more than the look-ahead below it holds no stop, so its ten posters are never measured
  // one by one: on Home that is most of the page, and every measurement on every press is time a TV's chip spends before it
  // can draw the highlight.
  const far = new Set()
  // A band above the screen counts as well: Up from the first rail must find the billboard's buttons even when the page has scrolled
  // them out of sight (it used to skip them and land on the search box, which on a television raises the keyboard).
  const above = -innerHeight * 0.9
  if (!rail) for (const w of document.querySelectorAll('.rowwrap')) { const r = w.getBoundingClientRect(); if (r.bottom <= above || r.top >= innerHeight + 400) far.add(w) }
  for (const n of (rail || document.querySelector('.pin-modal') || document.querySelector('#top > .menu:not(.out)') || document).querySelectorAll(FOCUSABLE)) { // a PIN box traps the remote: nothing behind it
    if (far.size && far.has(n.closest('.rowwrap'))) continue
    // The logo is never a stop: it is the logo, not a button (a tap or a click on it still goes home).
    if (n.closest('[hidden]') || n.classList.contains('arrow') || n.classList.contains('brand')) continue
    if (!(n.checkVisibility?.({ visibilityProperty: true }) ?? (n.offsetParent !== null || getComputedStyle(n).position === 'fixed'))) continue
    const r = n.getBoundingClientRect()
    if (r.width > 8 && r.height > 8 && r.bottom > above && r.top < innerHeight + 400) out.push({ el: n, r, cx: colOf(r), cy: r.top + r.height / 2 })
  }
  return out
}

/** Stops grouped into rows by where they are, never by what they are: anything whose vertical band overlaps the row, or
    starts within a third of a tile of its first item, is on that row. A rail of posters, a grid, a line of buttons and a
    lone search field all sort the same way, which is what lets Left/Right stay on one line and Up/Down find the next one. */
function focusRows(stops) {
  const rows = []
  for (const s of stops.slice().sort((a, b) => a.r.top - b.r.top)) {
    const row = rows[rows.length - 1]
    const same = row && (s.r.top < row.bottom - 1 || Math.abs(s.r.top - row.top) <= Math.min(s.r.height, row.h) / 3)
    if (!same) { rows.push({ top: s.r.top, bottom: s.r.bottom, h: s.r.height, items: [s] }); continue }
    row.items.push(s); row.bottom = Math.max(row.bottom, s.r.bottom); row.h = Math.max(row.h, s.r.height)
  }
  for (const row of rows) row.cy = (row.top + row.bottom) / 2
  return rows
}

/** Bring a newly highlighted thing into view, and only when it is really cut off. A rail of posters is its own sideways
    scroller, so the tile can be off the rail while the rail is on screen; the page then moves by the least that shows
    it. The old block/inline 'center' glide re-centred the page on every press, so the picture drifted under a highlight
    that had already jumped. On a television both moves are easeScroll's compositor glide (below). */
/** One glide for a television, in place of the browser's smooth scroll -- and drawn by the graphics chip, not by script.
    The scroll position jumps to where it is going in one step, and the content is put back where it was with a transform
    that then eases to nothing (a FLIP). A transform animation runs on the compositor by itself, so the slide stays smooth
    however busy the TV's processor is with the press that caused it; the old way set scrollTop on each of 13 frames, and
    every one of those waited on the main thread. A press during a glide picks it up from wherever it is on screen, so
    holding an arrow key is one continuous slide. The page glides #app (the header is outside it and stays put); a rail
    glides its cards together. */
const GLIDE_MS = 280, GLIDE_EASE = 'cubic-bezier(.2,.8,.2,1)'
/**
 * The page's own Up and Down glide is slower and gentler than a rail's sideways one. A row on a television is most of a screen
 * away, and the rail's quick, front-loaded curve covered a quarter of that in the first frame and crept the rest: a jump and a
 * crawl on every press. This one starts at about twice its average speed and settles, and a longer way takes a little longer.
 */
const PAGE_GLIDE_EASE = 'cubic-bezier(.3,.6,.25,1)'
const pageGlideMs = (d) => Math.round(Math.min(420, Math.max(300, 240 + Math.abs(d) * 0.4)))
const glides = new WeakMap()
/**
 * The glide moves things with the `translate` property, not `transform`, wherever the WebView has it. A rail's own children
 * are what glide, and a season pill is a rail's child that scales up when highlighted (its transform): a glide on
 * `transform` replaced that scale for the length of the slide, so holding Right through the seasons made every pill shrink,
 * slide into its neighbours and pop back. `translate` adds to the scale instead of replacing it.
 */
const GLIDE_PROP = (() => { try { return CSS.supports('translate', '1px 0px') ? 'translate' : 'transform' } catch { return 'transform' } })()
const glideFrame = (axis, v) => GLIDE_PROP === 'translate' ? { translate: axis === 'X' ? `${v}px 0px` : `0px ${v}px` } : { transform: `translate${axis}(${v}px)` }
/** How far a glide still in flight has the scroller's content drawn from where it really is (0 with none). */
function glideOffset(sc) {
  const g = glides.get(sc)
  if (!g) return 0
  const cs = getComputedStyle(g.els[0])
  if (GLIDE_PROP === 'translate') {
    const t = cs.translate
    if (!t || t === 'none') return 0
    const [x = '0', y = '0'] = t.split(/\s+/)
    return parseFloat(g.axis === 'X' ? x : y) || 0
  }
  const t = cs.transform
  if (!t || t === 'none') return 0
  const m = new DOMMatrixReadOnly(t)
  return g.axis === 'X' ? m.m41 : m.m42
}
function easeScroll(box, prop, to) {
  const sc = box === window ? document.scrollingElement : box
  const view = box === window ? innerHeight : prop === 'scrollTop' ? sc.clientHeight : sc.clientWidth
  const size = prop === 'scrollTop' ? sc.scrollHeight : sc.scrollWidth
  to = Math.max(0, Math.min(size - view, to))
  const from = sc[prop], axis = prop === 'scrollTop' ? 'Y' : 'X'
  const carry = glideOffset(sc)
  glides.get(sc)?.anims.forEach((a) => a.cancel())
  glides.delete(sc)
  sc[prop] = to
  const start = carry + (sc[prop] - from)
  // A rail's children glide one by one (it has no inner wrapper to move), but only those on screen during the slide need to:
  // a Discover row is thirty posters, and each animated one is a layer of its own for the graphics chip to make, place and
  // drop again, on every press of Left or Right.
  let els = box === window ? [app] : [...sc.children]
  if (box !== window && els.length > 8) {
    const r = sc.getBoundingClientRect(), reach = Math.abs(start) + 40
    const near = els.filter((el) => { const b = el.getBoundingClientRect(); return b.right > r.left - reach && b.left < r.right + reach })
    if (near.length) els = near
  }
  const page = box === window
  if (!page) railFade(sc, false) // a glide cut short by this one: its fade goes back to the mask, or on to the new glide's
  if (rmq.matches || Math.abs(start) < 2 || !els.length || !els[0].animate) return
  const anims = els.map((el) => el.animate([glideFrame(axis, start), glideFrame(axis, 0)], { duration: page ? pageGlideMs(start) : GLIDE_MS, easing: page ? PAGE_GLIDE_EASE : GLIDE_EASE }))
  const g = { els, anims, axis }
  glides.set(sc, g)
  if (!page) railFade(sc, true)
  anims[0].onfinish = () => { if (glides.get(sc) === g) { glides.delete(sc); if (!page) railFade(sc, false) } }
}

/* ---------- a rail's right-hand fade while it glides, on a television (I30) ----------
   At rest a rail that scrolls on fades out at its right edge through a mask (style.css, .rowwrap.more). A mask over moving
   content is drawn into a layer of its own and masked again on every frame of the movement, so while a television's rail
   glides sideways the mask comes off and the same fade is laid over the rail instead: a gradient in the colours of what is
   behind its edge, which the graphics chip only has to place. A television's light behind the glass holds still (style.css),
   so what is behind is known and fixed: the page colour, the light's patterns, and the Discover band's own colour. It is
   worked out from their own computed styles, once per glide (the rail does not move up or down while it glides sideways),
   to within a few pixels of the mask it stands in for. With anything else behind the rail, a light that moves, or a style
   that cannot be read, the mask simply stays, as before. */
const FADE_W = 72 // style.css: .rowwrap.more .row-scroll's mask fades over its last 72px
function railFade(sc, on) {
  const w = sc.parentElement
  if (!isTv || !w?.classList.contains('rowwrap') || !sc.classList.contains('row-scroll')) return
  if (!on) { w.classList.remove('gliding'); return }
  const fill = railFadeFill(sc, w)
  if (!fill) return
  let el = w.querySelector(':scope > .rw-fade')
  if (!el) { el = document.createElement('i'); el.className = 'rw-fade'; el.setAttribute('aria-hidden', 'true'); sc.after(el) }
  const st = `left:${sc.offsetLeft + sc.offsetWidth - FADE_W}px;top:${sc.offsetTop}px;width:${FADE_W}px;height:${sc.offsetHeight}px;background:${fill}`
  if (el.style.cssText !== st) el.style.cssText = st
  w.classList.add('gliding')
}
/** The overlay's background for this rail where it stands now, or null when it cannot be worked out (then the mask stays). */
function railFadeFill(sc, w) {
  try {
    const amb = document.getElementById('ambient')
    if (!amb || getComputedStyle(amb).display === 'none') return null
    const light = [...amb.children].filter((i) => getComputedStyle(i).display !== 'none')
    // The light must be still: a moving one would not be where these colours say it is.
    if (light.some((i) => { const c = getComputedStyle(i); return c.animationName !== 'none' && c.animationPlayState !== 'paused' })) return null
    const base = cssColor(getComputedStyle(amb).backgroundColor)
    if (!base || base[3] < 1) return null
    // Where the page will be once a glide of its own has landed (the rect read now includes its transform).
    const off = glideOffset(document.scrollingElement)
    const at = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top - off, width: r.width, height: r.height } }
    const layers = [] // bottom to top: [box, gradient]
    for (const i of light) {
      const box = i.getBoundingClientRect() // fixed: never moved by the page's glide
      for (const g of cssLayers(getComputedStyle(i).backgroundImage).reverse()) layers.push([box, g])
    }
    // Between the light and the rail: only the Discover band's colour (its ::before, across the whole screen) may lie.
    const band = w.closest('.disc-band')
    for (let a = w.parentElement; a && a !== document.body; a = a.parentElement) {
      const c = getComputedStyle(a)
      if (c.backgroundImage !== 'none' || (cssColor(c.backgroundColor)?.[3] ?? 0) > 0) return null
    }
    if (band) {
      const b = at(band), bc = getComputedStyle(band, '::before')
      if (bc.content !== 'none' && bc.backgroundImage !== 'none') {
        const box = { left: b.left + b.width / 2 - innerWidth / 2, top: b.top, width: innerWidth, height: b.height }
        for (const g of cssLayers(bc.backgroundImage).reverse()) layers.push([box, g])
      }
    }
    if (layers.some(([, g]) => !g)) return null
    const r = at(sc), x0 = r.left + r.width - FADE_W
    const behind = (x, y) => {
      let c = [base[0], base[1], base[2], 1]
      for (const [box, g] of layers) { const s = gradAt(g, box, x - box.left, y - box.top); c = c.map((v, k) => s[k] + v * (1 - s[3])) }
      return c.slice(0, 3).map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255))
    }
    // In bands 12px or so tall, each a fade along the edge in the colours behind it at that height, set edge to edge on whole
    // pixels (a band that overlapped the next by a fraction drew a darker line across the rail).
    const H = sc.offsetHeight, N = Math.max(1, Math.round(H / 12)), STEPS = 4
    const out = []
    for (let k = 0; k < N; k++) {
      const y0 = Math.round((k * H) / N), y1 = Math.round(((k + 1) * H) / N), y = r.top + (y0 + y1) / 2
      const stops = []
      for (let j = 0; j <= STEPS; j++) { const t = j / STEPS, c = behind(x0 + t * FADE_W, y); stops.push(`rgba(${c[0]},${c[1]},${c[2]},${t}) ${Math.round(t * FADE_W)}px`) }
      out.push(`linear-gradient(to right,${stops.join(',')}) 0 ${y0}px/100% ${y1 - y0}px no-repeat`)
    }
    return out.join(',')
  } catch { return null }
}
/** A computed colour (rgb(), rgba(), color(srgb ...)) as [r, g, b, a], each 0-1; null for anything else. */
function cssColor(s) {
  let m = /^rgba?\(([^)]*)\)$/.exec(s = String(s).trim())
  if (m) { const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); return p.length >= 3 && p.every(Number.isFinite) ? [p[0] / 255, p[1] / 255, p[2] / 255, p[3] ?? 1] : null }
  m = /^color\(srgb ([^)]*)\)$/.exec(s)
  if (m) { const p = m[1].split(/[\s/]+/).filter(Boolean).map(Number); return p.length >= 3 && p.every(Number.isFinite) ? [p[0], p[1], p[2], p[3] ?? 1] : null }
  if (s === 'transparent') return [0, 0, 0, 0]
  return null
}
/** Split at the commas that are not inside brackets. */
function topSplit(s) {
  const out = []; let depth = 0, from = 0
  for (let i = 0; i < s.length; i++) { const c = s[i]; if (c === '(') depth++; else if (c === ')') depth--; else if (c === ',' && !depth) { out.push(s.slice(from, i).trim()); from = i + 1 } }
  out.push(s.slice(from).trim())
  return out.filter(Boolean)
}
/** A computed background-image's layers (top first, as CSS lists them), each read by cssGradient (null where it cannot be). */
const cssLayers = (s) => (s === 'none' ? [] : topSplit(s).map(cssGradient))
/** The gradients the light and the Discover band are made of: linear (top to bottom) and radial (closest-side, or a size
    and a place), with colour stops in px or %. Anything else: null. */
function cssGradient(s) {
  const m = /^(linear|radial)-gradient\((.*)\)$/.exec(s)
  if (!m) return null
  const args = topSplit(m[2])
  const len = (v) => { const n = /^(-?[\d.]+)(px|%)$/.exec(v); return n ? { v: Number(n[1]), u: n[2] } : null }
  let shape = null
  if (!cssColor(args[0].replace(/\s+(-?[\d.]+(px|%))$/, ''))) {
    shape = args.shift()
    if (m[1] === 'linear' && !/^(to bottom|180deg)$/.test(shape)) return null
  }
  const stops = []
  for (const a of args) {
    const p = /^(.*?)(?:\s+(-?[\d.]+(?:px|%)))?$/.exec(a)
    const c = cssColor(p[1]); if (!c) return null
    stops.push({ c: [c[0] * c[3], c[1] * c[3], c[2] * c[3], c[3]], at: p[2] ? len(p[2]) : null })
  }
  if (stops.length < 2) return null
  const g = { kind: m[1], stops }
  if (m[1] === 'radial') {
    const r = /^(?:ellipse\s+)?(?:closest-side|(-?[\d.]+(?:px|%))\s+(-?[\d.]+(?:px|%)))(?:\s+at\s+(-?[\d.]+(?:px|%))\s+(-?[\d.]+(?:px|%)))?$/.exec(shape ?? 'closest-side')
    if (!r) return null
    g.rx = r[1] ? len(r[1]) : null; g.ry = r[2] ? len(r[2]) : null; g.cx = r[3] ? len(r[3]) : null; g.cy = r[4] ? len(r[4]) : null
  }
  return g
}
/** A gradient's premultiplied colour [r, g, b, a] at (x, y) in its box. */
function gradAt(g, box, x, y) {
  const L = (l, full, dflt) => (!l ? dflt : l.u === '%' ? (l.v / 100) * full : l.v)
  let t, ray
  if (g.kind === 'linear') { ray = box.height; t = y / ray }
  else {
    const cx = L(g.cx, box.width, box.width / 2), cy = L(g.cy, box.height, box.height / 2)
    const rx = g.rx ? L(g.rx, box.width) : Math.min(cx, box.width - cx), ry = g.ry ? L(g.ry, box.height) : Math.min(cy, box.height - cy)
    if (!(rx > 0 && ry > 0)) return [0, 0, 0, 0]
    ray = rx; t = Math.hypot((x - cx) / rx, (y - cy) / ry)
  }
  // Stop places as fractions of the ray; a stop with none is the first (0), the last (1), or evenly between its neighbours.
  const pos = g.stops.map((s, i) => (s.at ? (s.at.u === '%' ? s.at.v / 100 : s.at.v / ray) : i === 0 ? 0 : i === g.stops.length - 1 ? 1 : null))
  for (let i = 1; i < pos.length; i++) if (pos[i] == null) { let j = i; while (pos[j] == null) j++; for (let k = i; k < j; k++) pos[k] = pos[i - 1] + ((pos[j] - pos[i - 1]) * (k - i + 1)) / (j - i + 1) }
  for (let i = 1; i < pos.length; i++) pos[i] = Math.max(pos[i], pos[i - 1])
  if (t <= pos[0]) return g.stops[0].c
  for (let i = 1; i < pos.length; i++) if (t <= pos[i]) { const f = pos[i] > pos[i - 1] ? (t - pos[i - 1]) / (pos[i] - pos[i - 1]) : 1; return g.stops[i].c.map((v, k) => g.stops[i - 1].c[k] + (v - g.stops[i - 1].c[k]) * f) }
  return g.stops[g.stops.length - 1].c
}

function revealStop(el, dir = [0, 1]) {
  // Where things will be once any glide still under way has landed: a rect taken mid-glide includes its transform.
  const pageOff = isTv ? glideOffset(document.scrollingElement) : 0
  const b = el.getBoundingClientRect()
  let r = { left: b.left, right: b.right, width: b.width, height: b.height, top: b.top - pageOff, bottom: b.bottom - pageOff }
  // Sideways first, on the rail itself: the tile is brought in with a tile's width to spare on the side it came from,
  // so the next one is always visible beyond it and the rail never stops with the highlight hard against the edge.
  for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
    if (p.scrollWidth <= p.clientWidth + 1 || !/auto|scroll|overlay|hidden/.test(getComputedStyle(p).overflowX)) continue
    const railOff = isTv ? glideOffset(p) : 0
    if (railOff) r = { ...r, left: r.left - railOff, right: r.right - railOff }
    const pr = p.getBoundingClientRect(), pad = Math.min(r.width * 0.6, 90)
    const dxs = r.left < pr.left + pad ? r.left - pr.left - pad : r.right > pr.right - pad ? r.right - pr.right + pad : 0
    if (dxs) { if (isTv) easeScroll(p, 'scrollLeft', p.scrollLeft + dxs); else p.scrollBy({ left: dxs, behavior: smooth() }) }
    break
  }
  const glide = (y) => {
    if (Math.abs(y - scrollY) < 2) return
    if (isTv) easeScroll(window, 'scrollTop', y)
    else scrollTo({ top: y, behavior: rmq.matches ? 'auto' : 'smooth' })
  }
  // The top of the page -- the billboard's buttons, a show's Play and Download, or anything that is on screen with the
  // page at its very top -- is shown with the page at its very top: no strip of the page left hidden above it.
  const docTop = r.top + scrollY
  if (el.closest('.hero, .s-hero') || docTop + r.height < innerHeight * 0.72) { glide(0); return }
  // Then the page. Where it goes is worked out from the whole row (its heading and every poster in it), never from the one
  // poster: posters with a second line of text, a progress bar or a badge are not all the same height, and measuring each
  // one sent the page up and down by a few pixels on some presses of Right and not others.
  const band = el.closest('.rowwrap, .pills, .grid > *') ?? el
  const a = band === el ? r : (() => { const q = band.getBoundingClientRect(); return { top: q.top - pageOff, bottom: q.bottom - pageOff, height: q.height } })()
  const barH = top?.offsetHeight || 66
  // Left and Right stay on the row: the page never moves under them, unless the row is not wholly on screen at all.
  if (dir[0]) {
    if (a.top >= barH && a.bottom <= innerHeight) return
  } else if (isTv && band.matches('.rowwrap')) {
    // Up and Down through a television's rails: the highlighted rail always comes to the same place, its name just under the
    // top bar and the next rail showing below it, so every press moves the page by one rail and the highlight stays put
    // while the rows go by -- a TV home screen's rhythm. Moving only near an edge, and then to the middle, left some presses
    // still and others sliding most of a screen, the highlight jumping about between them.
    const head = band.previousElementSibling?.matches?.('h2.sec') ? band.previousElementSibling.getBoundingClientRect().top - pageOff : a.top
    glide(scrollY + head - barH - 26)
    return
  } else {
    // Up and Down: only when the row is near an edge, and then by enough to put it a little above the middle, with room for
    // its title below -- rather than the least that shows it, which left the row jammed against the bottom.
    const edge = isTv ? Math.max(180, innerHeight * 0.2) : Math.min(140, innerHeight * 0.16)
    if (!(a.top < edge || a.bottom > innerHeight - edge - 40)) return
  }
  // ...but never so far that the row's own heading goes under the top bar: on a television's 540-line page a row of posters
  // is half the screen tall, and centring it a little above the middle put "Crime" or "Picked for you" behind the logo.
  const head = band.previousElementSibling?.matches?.('h2.sec') ? band.previousElementSibling.getBoundingClientRect().top - pageOff : a.top
  const centred = scrollY + a.top + Math.min(a.height, innerHeight * 0.8) / 2 - innerHeight * 0.42
  glide(Math.max(0, Math.min(centred, scrollY + head - barH - (isTv ? 26 : 12)))) // clear of the TV bar's fade, too
}
// The column the highlight was last moved along, kept across Up and Down so a trip over a short row and back lands where
// it started instead of drifting toward the middle. Cleared by any sideways move or by focus arriving from elsewhere.
let stickyX = null, stickyEl = null
/** When Up or Down last moved the highlight, so a held key walks the rows at ROW_REPEAT_MS rather than the remote's repeat rate. */
let lastRowStep = 0
const ROW_REPEAT_MS = 200

addEventListener('keydown', (e) => {
  // Already handled where it happened (the PIN box closing itself on Escape): going back a page as well was a second action.
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || $('.player')) return
  const el = document.activeElement
  // A field the highlight is only resting on (tvLock, below) is not being typed in: the arrows move on from it like anything else.
  const typing = el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !el.dataset?.tvLock
  // Back on a remote, while a field has the keyboard: put the keyboard away first, leave the page alone. On a television the
  // highlight stays on the field (locked again), so Back does not strand it on nothing.
  if ((e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') && typing) { el.blur(); if (isTv && el.matches(TV_TEXT)) el.focus({ preventScroll: true }); e.preventDefault(); return }
  const openMenu = document.querySelector('#top > .menu:not(.out)')
  if (openMenu && (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack')) { e.preventDefault(); closeMenu(openMenu); $('#av')?.focus({ preventScroll: true }); return }
  if (document.querySelector('.pin-modal') && !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return // the PIN box has its own Back
  if ((e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') && !typing && backToTop()) { e.preventDefault(); return }
  if ((e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') && !typing && location.hash.length > 2) { history.back(); return }
  const dir = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key]
  // A held Up or Down on a remote repeats twenty times a second, and each repeat was a row: the page shot past half a dozen
  // rails in a blur and stopped wherever the key came up. Held, it moves a row at a steady walk instead.
  if (isTv && dir && dir[1] && e.repeat && !typing) {
    if (performance.now() - lastRowStep < ROW_REPEAT_MS) { e.preventDefault(); return }
  }
  // A remote's Up and Down must be able to leave a text field (to the next field or the button under it); Left and Right stay
  // with the caret. A dropdown keeps both, because Up and Down change its value.
  // Left and Right leave it too once the caret has nowhere left to go, or the logo beside the search bar could never be reached.
  const atEdge = () => { try { const { selectionStart: a, selectionEnd: b, value } = el; return a == null || (a === b && (dir[0] < 0 ? a === 0 : a === value.length)) } catch { return true } }
  const leaves = typing && isTv && dir && el.tagName === 'INPUT' && (dir[0] === 0 || atEdge())
  if (!dir || (typing && !leaves)) return
  const onThing = el && el !== document.body
  if (!onThing && !isTv) return // on a computer with nothing focused, arrows keep scrolling the page
  // The top bar is its own level: it is fixed, so once the page has scrolled it sits (on screen) between the page's rows above and below,
  // and "the nearest row above" from the first rail was the search box, with the billboard's buttons skipped.
  // Left and Right on a rail of posters stay on that rail (see below), so only the rail is measured: measuring every stop on
  // the page -- each poster of every rail near the screen, thirty to a Discover row -- was most of the script a press cost
  // on a television, on the press people make most.
  const rail = dir[0] && onThing && !el.closest('[data-navzone]') && !document.querySelector('.pin-modal, #top > .menu:not(.out)') ? el.closest('.row-scroll') : null
  const allStops = focusStops(rail), inBar = (st) => !!st.el.closest('#top')
  // A page laid out in columns (search: the keyboard on the left, the results on the right) marks each column as a zone. Up
  // and Down stay inside the zone the highlight is in -- grouped with the posters beside it, the keyboard's rows would
  // merge into one tall row and Down would leap over them -- while Left and Right cross from one zone to the next.
  const zoneOf = (n) => n?.closest?.('[data-navzone]') ?? null
  const zone = onThing ? zoneOf(el) : null
  const stops = zone ? allStops.filter((st) => inBar(st) || zoneOf(st.el) === zone) : allStops
  const topRows = focusRows(stops.filter(inBar)), bodyRows = focusRows(stops.filter((st) => !inBar(st)))
  const rows = [...topRows, ...bodyRows]
  if (!rows.length) return
  const [dx, dy] = dir
  const from = onThing ? el.getBoundingClientRect() : { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
  const oy = from.top + from.height / 2
  const ox = dy && stickyX != null && stickyEl === el ? stickyX : colOf(from)
  // The row the highlight is on; with nothing focused yet (a television that has just drawn the page) the row nearest the
  // middle of the screen stands in for it, so a first press still lands somewhere.
  const onScreen = rows.filter((row) => row.bottom > 0)
  const cur = (onThing && rows.find((row) => row.items.some((s) => s.el === el))) || (onScreen.length ? onScreen : rows).reduce((a, b) => (Math.abs(b.cy - oy) < Math.abs(a.cy - oy) ? b : a))
  let best = null, bestScore = Infinity
  if (dx) {
    // Left/Right stays on this row: the nearest thing beside us, and never a diagonal jump into another rail.
    for (const s of cur.items) {
      if (s.el === el) continue
      const along = (s.cx - ox) * dx
      if (along <= 4) continue
      const score = along + Math.abs(s.cy - oy) * 0.25
      if (score < bestScore) { bestScore = score; best = s.el }
    }
    // The edge of a zone: across into the next one, to whatever there sits nearest the same height.
    if (!best && zone) {
      for (const s of allStops) {
        if (inBar(s) || zoneOf(s.el) === zone) continue
        const along = (s.cx - ox) * dx
        if (along <= 4) continue
        const score = along * 0.3 + Math.abs(s.cy - oy)
        if (score < bestScore) { bestScore = score; best = s.el }
      }
    }
  } else {
    // Up/Down goes to the next row in that direction -- the nearest one, not any row in the half of the page -- and takes
    // the thing nearest our own column in it.
    let row = null, rowGap = Infinity
    if (topRows.includes(cur)) {
      // From the bar, Down goes to the first thing on screen below it.
      if (dy > 0) { const under = topRows.reduce((m, r) => Math.max(m, r.bottom), 0); for (const r of bodyRows) if (r.bottom > under + 4 && r.cy < rowGap) { rowGap = r.cy; row = r } }
    } else {
      for (const r of bodyRows) {
        if (r === cur) continue
        const gap = (r.cy - cur.cy) * dy
        if (gap <= 4 || gap >= rowGap) continue
        rowGap = gap; row = r
      }
      if (!row && dy < 0 && topRows.length) row = topRows[0] // the top of the page: the bar is next
    }
    for (const s of row?.items ?? []) {
      const score = Math.abs(s.cx - ox)
      if (score < bestScore) { bestScore = score; best = s.el }
    }
    // Into a line of pills (seasons, genres, the order): land on the one that is chosen, not on whichever happens to sit under
    // the column the highlight came from. Coming down from Resume used to land on Season 3 with Season 2 selected.
    if (row && row.items.every((s) => s.el.matches('.pill, .fchip'))) {
      const chosen = row.items.find((s) => s.el.matches('.pill[aria-selected="true"], .fchip.on, .pill[aria-pressed="true"]'))
      if (chosen) best = chosen.el
    }
  }
  // Nowhere further down the rails: on a television the press is used up here, or the WebView scrolled the page a notch by
  // itself at the last rail -- a little jolt under a highlight that had not moved. (Elsewhere it still scrolls, so text below
  // the last button can be read.)
  if (!best) { if (isTv && dy && el?.closest?.('.rowwrap')) e.preventDefault(); return }
  e.preventDefault()
  if (dy) lastRowStep = performance.now()
  best.focus({ preventScroll: true })
  // The remembered column carries a round trip over a short row, but it never STARTS at the top bar or the billboard: from the avatar
  // in the far corner it sent the next Down to the card at the far right of the first rail.
  const carried = dy && stickyX != null && stickyEl === el
  stickyX = dy ? (carried ? ox : el.closest?.('#top, .hero, .s-hero') ? null : ox) : null; stickyEl = dy && stickyX != null ? best : null
  revealStop(best, dir)
  // A remote's OK on a text field has to raise the on-screen keyboard: the focus above happens inside a key event, which
  // is what lets a WebView show it, but a field that already had focus never raises it again.
  if (/^(INPUT|TEXTAREA)$/.test(best.tagName)) { try { best.setSelectionRange?.(best.value.length, best.value.length) } catch {} }
})

/*
 * A television raises its on-screen keyboard the moment a text field is focused from a key press -- so walking down the
 * Settings page with the remote threw the keyboard up over every field the highlight passed. On a television a field the
 * highlight lands on is read-only (tvLock) until OK is pressed on it: then it becomes a field again and is focused afresh,
 * inside that press, which is what brings the keyboard up. Leaving it locks it again for next time.
 */
const TV_TEXT = 'input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=button]):not([type=submit]):not([type=reset]):not([type=color]):not([type=file]):not([type=hidden]), textarea'
if (isTv) {
  let reopening = false
  document.addEventListener('focusin', (e) => {
    const f = e.target
    if (reopening || !f?.matches?.(TV_TEXT) || f.readOnly || f.disabled || f.dataset.tvTyping) return
    f.readOnly = true; f.dataset.tvLock = '1'
  }, true)
  document.addEventListener('focusout', (e) => {
    const f = e.target
    if (reopening || !f?.dataset) return
    delete f.dataset.tvTyping
    // Read-only only while it has the highlight: a read-only field is skipped by a form's own checks and by script that sets it.
    if (f.dataset.tvLock) { delete f.dataset.tvLock; f.readOnly = false }
  }, true)
  document.addEventListener('keydown', (e) => {
    const f = document.activeElement
    if (!f?.dataset?.tvLock || !(e.key === 'Enter' || e.key === 'Select' || e.keyCode === 23)) return
    e.preventDefault(); e.stopImmediatePropagation()
    delete f.dataset.tvLock; f.readOnly = false; f.dataset.tvTyping = '1'
    reopening = true
    try { f.blur(); f.focus({ preventScroll: true }) } finally { reopening = false }
    try { f.setSelectionRange?.(f.value.length, f.value.length) } catch { /* not a text field */ }
  }, true)
}

/* ---------- router ---------- */
// The page the player was opened from, kept across one episode handing over to the next, so leaving the player can step
// back to it instead of stacking another copy of the show page on the history.
let lastHash = null, playerOrigin = null
// Where each page was left: how far it was scrolled and what had the highlight, so Back lands exactly where you were
// (the row, the tile, the episode) instead of at the top with nothing selected.
try { history.scrollRestoration = 'manual' } catch { /* the browser decides */ }
const viewState = new Map()
let navIdx = 0
/**
 * The shells this app runs in -- a television, the Android app, an installed PWA -- have no browser bar, so a Back press
 * the page lets through closes the app: Android finishes the activity when the WebView cannot go back. On those, the root
 * of the app keeps one entry behind the one it is on and absorbs the press (see armRoot). An ordinary browser tab is left
 * alone: Back there is the site before Flix, and taking it away would only trap the person in the tab.
 */
const shell = isTv || /FlixApp/.test(navigator.userAgent) || (() => { try { return matchMedia('(display-mode: standalone)').matches } catch { return false } })()
/**
 * Back at the root: put the absorbing entry back and stay where we are, instead of going past it and out of the app.
 * The entry the person backed onto is reused rather than added to, so pressing Back at the home screen ten times leaves
 * the history exactly as long as one press did -- a Back that walks through copies of the same page is the same bug
 * wearing a hat.
 */
function armRoot() {
  try {
    history.pushState({ flix: ++navIdx, guard: true }, '', location.href)
    lastHash = location.hash
  } catch { /* no history API: Back does whatever the browser does */ }
}
addEventListener('popstate', () => {
  // A real page change is routed by hashchange below. This is the one it cannot see: the address is already the one the
  // page is on, because the person pressed Back over the root's absorbing entry.
  if (!shell || location.hash !== lastHash || (location.hash !== '#/' && location.hash !== '')) return
  armRoot()
})
function captureView() {
  const el = document.activeElement
  let at = null
  if (el && el !== document.body && app.contains(el)) {
    const cell = el.closest('.row-scroll > *'), wrap = el.closest('.rowwrap')
    // A cell is a tile, or a card holding a tile and its + button: which of its stops had the highlight comes with it.
    if (cell && wrap) at = { row: [...app.querySelectorAll('.rowwrap')].indexOf(wrap), idx: [...wrap.querySelectorAll('.row-scroll > *')].indexOf(cell), sub: cell.matches(FOCUSABLE) ? 0 : [...cell.querySelectorAll(FOCUSABLE)].indexOf(el) }
    else {
      const q = (v) => JSON.stringify(String(v))
      const sel = el.id ? '#' + CSS.escape(el.id) : el.dataset.id ? `[data-id=${q(el.dataset.id)}]` : el.matches('.ep[data-i]') ? `.ep[data-i=${q(el.dataset.i)}]`
        : el.dataset.k ? `.pill[data-k=${q(el.dataset.k)}]` : el.dataset.s && el.matches('.pill') ? `.pill[data-s=${q(el.dataset.s)}]` : el.getAttribute('href') ? `[href=${q(el.getAttribute('href'))}]` : null
      if (sel) at = { sel }
    }
  }
  // On a show page the episode list is one season's: which one goes with it, or Back would light up the same place in
  // whichever season the page opens on.
  const season = app.querySelector('.pills[role="tablist"] .pill[aria-selected="true"]')?.dataset.k ?? null
  return { y: scrollY, at, season }
}
function restoreView(v) {
  if (v.season != null) {
    const pill = app.querySelector(`.pills[role="tablist"] .pill[data-k=${JSON.stringify(String(v.season))}]`)
    if (pill && pill.getAttribute('aria-selected') !== 'true') pill.click() // draws that season's episodes, synchronously
  }
  restoreOwed = null
  window.scrollTo({ top: v.y, behavior: 'instant' })
  let el = null
  try { el = v.at?.sel ? app.querySelector(v.at.sel) : v.at ? app.querySelectorAll('.rowwrap')[v.at.row]?.querySelectorAll('.row-scroll > *')[v.at.idx] : null } catch { /* a selector that no longer parses */ }
  if (el && !el.matches(FOCUSABLE)) el = [...el.querySelectorAll(FOCUSABLE)][Math.max(0, v.at?.sub ?? 0)] ?? el.querySelector(FOCUSABLE) // a card: the stop inside it
  // Part of the page is not there yet (Home's Discover rows on a first visit): the scroll stopped short, or the place that had
  // the highlight is missing. Owed until it arrives (payRestore), unless the person has moved on by then.
  if (!el) { if (v.at || Math.abs(scrollY - v.y) > 2) restoreOwed = { hash: location.hash, v, y: scrollY, el: document.activeElement }; return }
  el.focus({ preventScroll: true })
  el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'instant' }) // the rail it sits in is brought round to it
}
/** A restoreView that could not land yet, and what the screen was when it stopped (see restoreView). */
let restoreOwed = null
/** Late content has arrived: finish a restore that was owed, if nothing has been scrolled or highlighted since. */
function payRestore() {
  const o = restoreOwed
  restoreOwed = null
  if (!o || o.hash !== location.hash || Math.abs(scrollY - o.y) > 2 || document.activeElement !== o.el) return
  restoreView(o.v)
}
let staleShell = false
/** What a page asks the server for, so the asking can start with the sign-in check. A show straight from the player waits
    for its last position to be saved first (seriesView), so it is not asked ahead. */
function pagePaths(parts, query) {
  if (!parts.length && !query) return ['/api/home', '/api/leaving']
  if (parts[0] === 'series' && /^\d+$/.test(parts[1] ?? '') && !cameFrom?.startsWith('#/play/')) return ['/api/series/' + parts[1]]
  return []
}
/** Home, or a show opened before, drawn at once from what it was last drawn from (see pageCache); false when it cannot be.
    Not a show straight from the player: its Resume button would offer the episode just finished until the redraw. */
async function drawKept(parts, query, token, arrived) {
  if (!pagePaths(parts, query).length) return false
  if (profiles().length > 1 && !picked()) return false
  let render
  try { render = await keptView(() => (parts[0] === 'series' ? seriesView(parts[1]) : homeView(null))) } catch { return false }
  if (token !== navToken) return false
  await swap(render)
  if (arrived && viewState.has(location.hash)) restoreView(viewState.get(location.hash))
  return true
}
/** The fresh answers differ from the ones the page was drawn from: drawn again where it stands -- the same scroll, the same
    highlight, and none of the entrances, so it reads as the page updating rather than loading twice. Left alone while a
    trailer is open, a menu or a box is up: the next visit has the new answers anyway. */
function quietRedraw(render) {
  if (document.querySelector('.pv-stage, .pv-grow, .pin-modal, .menu:not(.out)')) return
  const st = captureView()
  document.documentElement.classList.add('redraw')
  cleanup?.(); cleanup = null
  render()
  centerFills()
  restoreView(st)
  setTimeout(() => document.documentElement.classList.remove('redraw'), 900)
}
async function route() {
  const routeT0 = Date.now()
  document.documentElement.classList.toggle('in-player', location.hash.startsWith('#/play/') || location.hash.startsWith('#/offplay/')) // the light behind the glass is off while an episode plays
  if (staleShell && !location.hash.startsWith('#/play/')) return location.reload()
  if (lastHash != null && !$('.player')) viewState.set(lastHash, captureView())
  // A new page is a new history entry with no state; Back and Forward arrive with the number this code gave them.
  const hst = history.state
  const arrived = hst && typeof hst.flix === 'number'
  if (arrived) navIdx = hst.flix; else { try { history.replaceState({ flix: ++navIdx }, '') } catch { /* no history */ } }
  // At the root, the person must be sitting on the guard entry, not on the last entry of the app: a page opened straight
  // into has nothing but the app's own home screen behind it, and a Back from there is a page load out of the app that no
  // handler can catch (see armRoot). One push, of the address already showing, so nothing is re-rendered.
  if (shell && (location.hash === '#/' || location.hash === '') && !hst?.guard) armRoot()
  cleanup?.(); cleanup = null
  clearTimeout(retryT)
  restoreOwed = null
  const fromHash = lastHash
  cameFrom = fromHash
  lastHash = location.hash
  if (location.hash.startsWith('#/play/') && !fromHash?.startsWith('#/play/')) playerOrigin = fromHash
  const token = ++navToken
  ahead.clear()
  {
    const [p, q] = location.hash.slice(1).split('?')
    const ps = p.split('/').filter(Boolean)
    // Not while the server is known to be unreachable (wasOffline): each retry asked ahead for the page's answers too, and
    // drew Home from its last visit only to put "Can't reach Flix" back over it once the sign-in check failed.
    if (me && !wasOffline) pagePaths(ps, q).forEach(askAhead)
  }
  let instant = false
  if (me && !staleShell && !wasOffline) { const [p, q] = location.hash.slice(1).split('?'); instant = await drawKept(p.split('/').filter(Boolean), q, token, arrived) }
  if (token !== navToken) return
  let st
  try { st = await api('/api/me', null, 'GET', 15000) } catch (e) {
    if (token !== navToken) return
    // Can't reach Flix but there are episodes saved on this device: that is what the app shows, and they play without the server.
    if (!e.gate && canDownload && (await dl.list()).length) {
      const [p0, p1] = location.hash.slice(1).split('?')[0].split('/').filter(Boolean)
      const render = p0 === 'offplay' && p1 ? await offlinePlayView(p1) : await downloadsView(true)
      if (token !== navToken) return
      wasOffline = true
      clearTimeout(retryT); retryT = setTimeout(() => { if (!$('video')) route() }, 15000)
      return swap(render)
    }
    wasOffline = true
    offlineView(e.message, !!e.gate)
    return
  }
  wasOffline = false; offlineTries = 0
  me = st.user
  myState = st
  applyCueSize()
  if (me && !logHelloSent) { logHelloSent = true; logHello() }
  if (me && !profiles().some((p) => p.name === me.name)) rememberProfile()
  else if (me) syncProfileAvatar()
  renderTop()
  syncDownloads().catch(() => {})
  top.classList.toggle('solid', scrollY > 30)
  const [path, query] = location.hash.slice(1).split('?')
  const parts = path.split('/').filter(Boolean)
  document.documentElement.classList.toggle('on-search', parts[0] === 'search')
  if (parts[0] === 'join' && parts[1]) return swap(joinView(parts[1]))
  if (parts[0] === 'profiles' && profiles().length) return swap(profilesView())
  if (!me || parts[0] === 'signin') { if (token === navToken) return swap(authView(!me && st.needsSetup)); return }
  // A shared device asks who is watching each time the app is opened.
  if (profiles().length > 1 && !picked() && parts[0] !== 'play' && parts[0] !== 'offplay') { markPicked(); return swap(profilesView()) }
  // Opening a show can take a moment on the server. Show the placeholder at once rather than leave the old page up, which looks like the tap did nothing.
  const relevant = pagePaths(parts, query)
  relevant.forEach((p) => pageChanged.delete(p))
  const slow = instant ? null : setTimeout(() => { if (token === navToken) { window.scrollTo({ top: 0, behavior: 'instant' }); app.innerHTML = skeleton(parts[0] === 'series' ? 'series' : 'home') } }, app.innerHTML.trim() ? 120 : 200)
  try {
    let render
    if (parts[0] === 'series') render = await seriesView(parts[1])
    else if (parts[0] === 'play') render = playView(parts[1], parts[2], parts[3])
    else if (parts[0] === 'profile') render = profileView()
    else if (parts[0] === 'genre' && parts[1]) render = await genreView(decodeURIComponent(parts[1]))
    else if (parts[0] === 'search' && isTv) render = searchTvView()
    else if ((parts[0] === 'downloads' || parts[0] === 'offplay') && !canDownload) { clearTimeout(slow); go('#/'); return }
    else if (parts[0] === 'downloads') render = await downloadsView()
    else if (parts[0] === 'offplay' && parts[1]) render = await offlinePlayView(parts[1])
    else if ((parts[0] === 'settings' || parts[0] === 'admin') && me.is_admin) render = await settingsView(parts[0] === 'admin' ? LEGACY_SECTION[parts[1] ?? ''] ?? 'torrents' : SETTINGS_PILLS.some(([id]) => id === parts[1]) ? parts[1] : 'torrents')
    else render = await homeView(new URLSearchParams(query).get('q'))
    clearTimeout(slow)
    if (token !== navToken) return
    // Typing went on while these results were fetched: live search has already drawn (or is drawing) the newer ones.
    if (!parts.length && query && location.hash !== '#' + path + '?' + query) return
    if (instant) { if (relevant.some((p) => pageChanged.has(p))) quietRedraw(render) }
    else {
      await swap(render)
      if (arrived && viewState.has(location.hash) && parts[0] !== 'play') restoreView(viewState.get(location.hash))
    }
    const took = Date.now() - routeT0
    if (took > 1500 && !instant && parts[0] !== 'play') clog('slowpage', {}, { page: parts[0] ?? 'home', ms: took })
    // The strip is only ever shown at the top of Home, so it is only checked there (see healthBanner).
    if (me.is_admin && !parts.length && !query) healthBanner(undefined, true)
    else hbStop()
  } catch (e) {
    clearTimeout(slow)
    // A page already drawn from its last visit stays up when the fresh answers fail to come (a show that has gone excepted).
    if (instant && e.status !== 404) { clog('apierror', {}, { path: 'page refresh', said: String(e.message).slice(0, 200) }); return }
    if (token === navToken) {
      // A show that is gone (or not for this profile) will not come back on a retry: Home is the way on, said plainly and not
      // in the error colour. Anything else -- a server that did not answer, a timeout -- is worth trying again.
      if (e.status === 404) {
        const notYet = /not available yet/i.test(e.message)
        app.innerHTML = `<div class="pad page-msg"><div class="empty fill"><b class="gone-h">${notYet ? 'This show isn’t available right now' : 'This show isn’t here any more'}</b><span class="dim">${notYet ? 'BTN doesn’t have all of its first season at the moment, or Flix hasn’t finished reading it. It comes back by itself when it does. Nothing needs to be downloaded for a show to open.' : 'It may have been removed from Flix, or it isn’t available on this profile.'}</span><div class="empty-acts"><a class="btn primary" href="#/" id="retry">Home</a><a class="btn" href="#/" id="tobrowse">Browse all shows</a></div></div></div>`
        $('#tobrowse').onclick = () => { try { sessionStorage.setItem('flix.toDisc', '1') } catch { /* ignore */ } }
      } else {
        app.innerHTML = `<div class="pad page-msg"><div class="empty err">${esc(e.message)}<div class="empty-acts"><button class="btn primary" id="retry">Try again</button><a class="btn" href="#/">Home</a></div></div></div>`
        $('#retry').onclick = () => route()
      }
      if (isTv) $('#retry').focus({ preventScroll: true })
    }
  }
}
addEventListener('hashchange', route)

/**
 * Asked for by voice, through the Android app (MainActivity): "Play Severance on Flix" plays it, from the episode this
 * person is on (the show page's own Play: the one in progress, else the next one not watched); "Search for ... on Flix"
 * opens search with the words typed in. A show that cannot be played right now opens its page instead, and words that
 * match no show open search for them, so a voice request always lands somewhere that answers it.
 */
window.__flixVoice = async (kind, words) => {
  const q = String(words || '').trim()
  const search = () => { try { sessionStorage.setItem('flix.tvq', q.toLowerCase().slice(0, 40)) } catch { /* no storage */ } if (location.hash === '#/search') route(); else go('#/search') }
  for (let i = 0; !me && i < 60; i++) await new Promise((r) => setTimeout(r, 250)) // just opened: wait for the sign-in to be read
  if (!me) return
  if (kind === 'search') return isTv ? search() : go('#/')
  // "Play Flix" / "resume" with nothing named: the episode at the head of Continue watching, if there is one.
  if (!q) {
    if (window.__flixMedia?.('play')) return
    const c = await api('/api/continue').catch(() => null), it = c?.items?.[0]
    return it ? go(`#/series/${it.seriesId}`) : go('#/')
  }
  const norm = (x) => String(x).toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim()
  const find = async (local) => (await api('/api/series?q=' + encodeURIComponent(q) + (local ? '&local=1' : '')).catch(() => null))?.series || []
  let list = await find(true)
  if (!list.length) list = await find(false)
  const want = norm(q)
  const pick = list.find((x) => norm(x.name) === want) || list.find((x) => norm(x.name).startsWith(want)) || list[0]
  if (!pick) return isTv ? search() : go('#/')
  const s = await api('/api/series/' + pick.id).catch(() => null)
  const ep = s && nextEpisode(s.episodes, freshCurrent(pick.id, s.current)).hero
  go(ep ? playHref(pick.id, ep) : `#/series/${pick.id}`)
}
// The app started (or was brought back) by a voice request before this page was ready: it is handed over now.
try { window.FlixMedia?.ready?.() } catch { /* not the Android app */ }
if ('serviceWorker' in navigator) {
  // A new version takes over (sw.js skips waiting) while this page is still running the old code against the new server, which
  // is what needed the app force-closed. Start over on the new one -- at the next page change when a film is playing.
  const hadWorker = !!navigator.serviceWorker.controller
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadWorker || staleShell) return
    staleShell = true
    if (!$('.player')) location.reload()
  })
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}
// Opened straight into a page -- a resumed PWA, a TV's last-used shortcut, a shared link -- the browser's history holds
// nothing of Flix's behind that entry, so Back left the app instead of going to the page before it. Put the home page
// behind it, so Back behaves as it does when the app is entered at home and everything after that is ordinary browsing.
// The entries use the router's own numbering, so the deep page is a normal entry that Back and Forward walk like any
// other. `deep` is read BEFORE the replaceState: it is the address that call changes, and reading location.hash after it
// is what made this put the home screen twice and throw the page the person opened away.
const deep = location.hash && location.hash !== '#/' && location.hash !== '#' ? location.hash : null
try {
  history.replaceState({ flix: 0, root: true }, '', '#/')
  if (deep) history.pushState({ flix: 1 }, '', deep)
  // At the root on a shell: the one absorbing entry that stops Back from closing the app (see armRoot).
  else if (shell) history.pushState({ flix: 1, guard: true }, '', '#/')
} catch { /* no history API: Back does whatever the browser does */ }
route()

/**
 * Captions sit one line up from the very bottom of the picture. The browser puts a cue with no position of its own on the
 * last line, which with the smaller outlined captions read as hugging the edge of the screen. A cue that carries a
 * position from the file (a sign, a speaker on the left) keeps it. Runs once the track's cues have loaded.
 */
function liftCues(el) {
  el.addEventListener('load', () => {
    for (const c of el.track?.cues ?? []) if (c.line === 'auto') { c.snapToLines = true; c.line = -2 }
  })
}

/* ---------- what the player (public/player.js) uses from here ---------- */
const setLogPlayer = (v) => { logPlayer = v }
const setCleanup = (v) => { cleanup = v }
export {
  $,
  CAN_PLAY,
  I,
  TRAILER_SOUND_OUT_MS,
  api,
  app,
  artSlideshow,
  likelyFirst,
  askConfirm,
  bigScreen,
  cleanup,
  clog,
  closeMenu,
  epName,
  epShort,
  esc,
  flashNote,
  isCar,
  isTv,
  liftCues,
  logPlayer,
  mbps,
  me,
  pageBack,
  playerOrigin,
  previewsOn,
  rmq,
  route,
  saveProgress,
  spaceModal,
  store,
  top,
  trailerIdsOf,
  trailerSound,
  ytApi,
  ytIdentity,
  ytSettled,
  videoTrailer,
  readyWatch,
  playHref,
  setLogPlayer,
  setCleanup,
}
