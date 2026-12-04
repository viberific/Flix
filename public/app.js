import * as dl from '/downloads.js'
import { isPlaying } from '/playclock.js'
import { dropNative, makeNative, nativeAudio, nativeOk } from '/nativevideo.js'
const $ = (s, el = document) => el.querySelector(s)
const app = $('#app'), top = $('#top')
const rmq = matchMedia('(prefers-reduced-motion: reduce)')
const smooth = () => (rmq.matches ? 'auto' : 'smooth')
let me = null, cleanup = null, navToken = 0, retryT = null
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
async function wentThroughGate() {
  try {
    const r = await fetch('/api/me', { redirect: 'manual', cache: 'no-store' })
    return r.type === 'opaqueredirect' || (r.redirected && !String(r.url).endsWith('/api/me'))
  } catch { return false }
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
    const now = Date.now(), seen = logSeen.get(kind) ?? { n: 0, at: now }
    if (now - seen.at > 60_000) { seen.n = 0; seen.at = now }
    if (++seen.n > 30 && !/error|fail/.test(kind)) return // 30 a minute of one kind is the story; errors always go
    logSeen.set(kind, seen)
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
    viewport: `${innerWidth}x${innerHeight}`, dpr: devicePixelRatio, lang: navigator.language, canPlay: CAN_PLAY, hls: !!window.Hls?.isSupported?.(),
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

async function api(path, body, method, timeoutMs) {
  const apiT0 = Date.now()
  let res
  if (path === '/api/diag/client' && body && !body.sid) {
    let st = {}
    try { st = logPlayer?.state?.() ?? {} } catch { /* torn down */ }
    body = { ...body, sid: LOG_SID, pid: logPlayer?.pid ?? null, ctx: { ...st, ...(body.ctx ?? {}) } }
  }
  try {
    res = await fetch(path, { method: method ?? (body ? 'POST' : 'GET'), headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, cache: 'no-store',
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined })
  } catch (e) {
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
    throw new Error(`Flix answered ${res.status}${res.statusText ? ' ' + res.statusText : ''}.`)
  }
  const data = await res.json().catch(() => ({}))
  const took = Date.now() - apiT0
  if (res.status >= 500) clog('apierror', {}, { path: path.split('?')[0].slice(0, 120), status: res.status, ms: took, said: String(data.error ?? '').slice(0, 200) })
  else if (took > 5000 && !path.startsWith('/api/diag')) clog('slowapi', {}, { path: path.split('?')[0].slice(0, 120), status: res.status, ms: took })
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, pin: !!data.pin, gated: !!data.gated, after: data.after ?? null, space: !!data.space, need: Number(data.need) || 0 })
  return data
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const gb = (n) => (n / 1073741824).toFixed(2) + ' GB'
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
function avMark(id, name) {
  const key = AV_TONES[id] ? id : AVATARS[hue(name || '?') % AVATARS.length]
  const [, a, b] = AV_TONES[key]
  const ch = [...String(name || '?').trim()][0]?.toUpperCase() || '?'
  return `<span class="avm" style="--a:${a};--b:${b}" aria-hidden="true"><span>${esc(ch)}</span></span>`
}

const I = {
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z"/></svg>',
  plus: '<svg class="pl" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5-7 7 7 7"/></svg>',
  next: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 5 7 7-7 7"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 11v9H4v-9zM7 11l4-8a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.8 20H7"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="transform:scaleY(-1)"><path d="M7 11v9H4v-9zM7 11l4-8a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.8 20H7"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
  dl: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/></svg>',
  // Save to this phone for offline viewing: a phone with an arrow going into it. Not the plain arrow, which is Flix fetching a show.
  phoneDl: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M12 7.5v6"/><path d="m9.4 11.2 2.6 2.6 2.6-2.6"/><path d="M10 17.5h4"/></svg>',
  // Saved on this device: a phone with a tick on it, the way Netflix marks a downloaded episode.
  saved: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="m9.2 12.2 2 2 3.8-4.2"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="8.5" y="8.5" width="7" height="7" rx="1.2"/></svg>',
  check: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>',
  // The F's middle arm is a play button. Same artwork as /icon.svg.
  logo: '<svg viewBox="0 0 512 512" aria-hidden="true"><defs><linearGradient id="fxl-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#232838" stop-opacity=".5"/><stop offset="1" stop-color="#06070b" stop-opacity=".66"/></linearGradient><radialGradient id="fxl-hl" cx=".2" cy="0" r="1"><stop offset="0" stop-color="#fff" stop-opacity=".3"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></radialGradient><radialGradient id="fxl-gl" cx=".88" cy="1" r=".95"><stop offset="0" stop-color="#ff3d6e" stop-opacity=".4"/><stop offset=".65" stop-color="#ff3d6e" stop-opacity="0"/></radialGradient><linearGradient id="fxl-ed" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".6"/><stop offset=".45" stop-color="#fff" stop-opacity=".08"/><stop offset="1" stop-color="#ff8a4c" stop-opacity=".5"/></linearGradient></defs><rect width="512" height="512" rx="118" fill="url(#fxl-bg)"/><rect width="512" height="512" rx="118" fill="url(#fxl-gl)"/><rect width="512" height="512" rx="118" fill="url(#fxl-hl)"/><rect x="2" y="2" width="508" height="508" rx="116" fill="none" stroke="url(#fxl-ed)" stroke-width="4"/><g fill="#fff"><rect x="140" y="116" width="76" height="280" rx="38"/><rect x="140" y="116" width="232" height="76" rx="38"/><path transform="translate(242 287) scale(.906) translate(-242 -287)" d="M242 228c0-16 17-26 31-18l102 59c14 8 14 28 0 36l-102 59c-14 8-31-2-31-18z"/></g></svg>',
}

/** On a television a poster tile is asked for at 342px (src/art.ts getPosterThumb): a hundred full-size posters were
    hundreds of megabytes of decoded pictures on a set with little memory to spare, and that is what made its menus drag. */
const tvPoster = (url) => isTv && /^\/api\/art\/\d+\/poster$/.test(url) ? url + '?w=342' : url
/** A poster-shaped block: generated colour + title underneath, real artwork fades in over it once loaded. */
const art = (url, name) => `<div class="poster ph" style="--h:${hue(name)}"><span class="ph-t">${esc(name)}</span>${url ? `<img class="fade" loading="lazy" decoding="async" src="${esc(tvPoster(url))}" alt="" onload="this.classList.add('in')" onerror="this.remove()">` : ''}</div>`

/** Set a hero backdrop: banner if it exists, then the trailer's still frame, otherwise a blurred poster. */
function backdrop(el, banner, poster, still) {
  const load = (u, cls) => new Promise((ok, no) => { if (!u) return no(); const i = new Image(); i.onload = () => ok(u); i.onerror = no; i.src = u }).then((u) => { el.style.backgroundImage = `url("${u}")`; el.className = 'bd ' + cls; requestAnimationFrame(() => el.classList.add('in')) })
  load(banner, '').catch(() => load(still, '')).catch(() => load(poster, 'blur')).catch(() => {})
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
    return `<div class="skeleton"><section class="s-hero"><div class="s-in pad"><div class="skel" style="width:200px;aspect-ratio:2/3;flex:none"></div>
      <div class="s-meta" style="flex:1;display:grid;gap:14px;align-content:end">${bar('55%', 44)}${bar('38%', 16, 1)}${bar('260px', 46, 2, 'border-radius:999px')}</div></div></section>
      <div class="pad">${bar('70ch', 14, 1, 'max-width:100%;margin-top:26px')}${bar('60ch', 14, 2, 'max-width:100%;margin-top:10px')}
      <div style="margin-top:34px;display:grid;gap:12px">${[0, 1, 2, 3, 4].map((i) => `<div class="skel" style="height:92px;--k:${i}"></div>`).join('')}</div></div></div>`
  }
  const row = (n) => `<div class="skel" style="width:180px;height:20px;margin:26px 0 12px;--k:${n}"></div><div style="display:flex;gap:18px;overflow:hidden">${[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => `<div style="flex:none;width:168px"><div class="skel" style="aspect-ratio:2/3;--k:${i + n}"></div>${bar('70%', 12, i + n, 'margin-top:10px')}</div>`).join('')}</div>`
  return `<div class="skeleton"><div class="skel" style="height:min(${isTv ? 52 : 66}vh,${isTv ? 440 : 560}px);border-radius:0;position:relative"><div class="pad" style="position:absolute;left:0;right:0;bottom:40px;display:grid;gap:14px">${bar('34%', 46, 1, 'background:rgba(255,255,255,.07)')}${bar('18%', 16, 2, 'background:rgba(255,255,255,.07)')}<div style="display:flex;gap:12px">${bar('150px', 46, 3, 'border-radius:999px;background:rgba(255,255,255,.1)')}${bar('130px', 46, 4, 'border-radius:999px;background:rgba(255,255,255,.07)')}</div></div></div><div class="pad">${row(0)}${row(2)}</div></div>`
}

/* ---------- top bar ---------- */
/** Set when typing in the search field opened the results page: the new header picks up the field where the old one left off. */
let keepSearch = false
function renderTop() {
  if (!me) { top.hidden = true; return }
  top.hidden = false
  const typed = keepSearch ? $('#q') : null, typedAt = typed ? [typed.value, typed.selectionStart, typed.selectionEnd] : null
  keepSearch = false
  top.innerHTML = `<a class="brand" href="#/" aria-label="Flix home">${I.logo}<span>Flix</span></a>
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
  let liveT = 0, fullT = 0, liveN = 0
  const show = (view, v) => {
    if (!/^#?\/?(\?|$)/.test(location.hash)) return
    history.replaceState(null, '', v ? '#/?q=' + encodeURIComponent(v) : '#/')
    if (v && $('#app [data-live]')?.dataset.live === view.key) return
    view(); centerFills()
  }
  q.oninput = () => {
    clearTimeout(liveT); clearTimeout(fullT)
    const v = q.value.trim(), mine = ++liveN
    // Typing on any other page (a show, Settings) goes straight to the results, the way it does from Home: before this the
    // field took the letters and nothing happened until Enter. It is a page of its own, so Back returns to where it started,
    // and the field keeps focus, the caret and anything typed while the results page is being built (see renderTop).
    if (v && !/^#?\/?(\?|$)/.test(location.hash)) { keepSearch = true; go('#/?q=' + encodeURIComponent(v)); return }
    liveT = setTimeout(async () => {
      if (!v) { const r = await homeView('').catch(() => null); if (r && mine === liveN) { show(r, v); window.scrollTo({ top: 0, behavior: 'instant' }) } return }
      const quick = await homeView(v, true).catch(() => null)
      if (quick && mine === liveN) show(quick, v)
    }, 120)
    if (v.length >= 2) fullT = setTimeout(async () => {
      const full = await homeView(v).catch(() => null)
      if (full && mine === liveN) show(full, v)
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
/* ---------- the Flix sound ---------- */
/**
 * Flix's own sound, made entirely in the browser (Web Audio) so there is no sound file to ship: two soft, rounded mallet notes rising
 * a fourth, and a warm, slightly detuned add9 pad that blooms under the second one and settles away, all through a gentle low-pass
 * and a small synthetic room reverb so nothing is bright or sharp. Played as the player opens, which happens on a tap, so the
 * browser allows it. It never throws: no audio support, or a browser that insists on a tap first, is just a silent intro.
 */
let audioCtx = null, roomIR = null
function flixSting() {
  try {
    if (store.get('sting', true) === false) return
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC) return
    audioCtx ??= new AC()
    const c = audioCtx
    if (c.state === 'suspended') c.resume().catch(() => {})
    const t = c.currentTime + 0.05
    // Master: a soft overall level, a low-pass that rounds off any edge, and a gentle compressor.
    const out = c.createGain(); out.gain.value = 0.55
    const tone = c.createBiquadFilter(); tone.type = 'lowpass'; tone.frequency.value = 3200; tone.Q.value = 0.5
    const comp = c.createDynamicsCompressor(); comp.threshold.value = -20; comp.ratio.value = 3; comp.attack.value = 0.02
    out.connect(tone); tone.connect(comp); comp.connect(c.destination)
    // A small room: decaying stereo noise as the impulse response, mixed in quietly so the notes have air around them.
    if (!roomIR) {
      const len = Math.floor(c.sampleRate * 2.4); roomIR = c.createBuffer(2, len, c.sampleRate)
      for (let ch = 0; ch < 2; ch++) { const d = roomIR.getChannelData(ch); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3.2 }
    }
    const verb = c.createConvolver(); verb.buffer = roomIR
    const wet = c.createGain(); wet.gain.value = 0.42
    verb.connect(wet); wet.connect(tone)
    const send = (node) => { node.connect(out); node.connect(verb) }
    // 1. Mallet notes: a sine with faint upper partials, a soft (not instant) attack and a long, smooth decay.
    const mallet = (f, at, peak, ring) => {
      const g = c.createGain(); g.gain.setValueAtTime(0.0001, at)
      g.gain.exponentialRampToValueAtTime(peak, at + 0.018); g.gain.exponentialRampToValueAtTime(0.0001, at + ring)
      send(g)
      for (const [mul, lvl, len] of [[1, 1, 1], [2, 0.12, 0.45], [3.98, 0.03, 0.18]]) {
        const o = c.createOscillator(), pg = c.createGain(); o.type = 'sine'; o.frequency.value = f * mul
        pg.gain.setValueAtTime(lvl, at); pg.gain.exponentialRampToValueAtTime(lvl * 0.001, at + ring * len)
        o.connect(pg); pg.connect(g); o.start(at); o.stop(at + ring + 0.05)
      }
    }
    const n1 = t + 0.18, n2 = n1 + 0.3
    mallet(440.0, n1, 0.32, 1.4)    // A4
    mallet(587.33, n2, 0.36, 2.4)   // D5
    // 2. A warm D add9 pad: pairs of slightly detuned sines through a low-pass that opens as it swells and closes as it fades.
    const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 0.7
    lp.frequency.setValueAtTime(500, n2); lp.frequency.exponentialRampToValueAtTime(2200, n2 + 0.7); lp.frequency.exponentialRampToValueAtTime(600, n2 + 2.8)
    const pad = c.createGain(); pad.gain.setValueAtTime(0.0001, n2)
    pad.gain.exponentialRampToValueAtTime(0.22, n2 + 0.6); pad.gain.setTargetAtTime(0.0001, n2 + 1.1, 0.55)
    lp.connect(pad); send(pad)
    for (const [f, lvl] of [[146.83, 0.5], [220.0, 0.38], [369.99, 0.3], [659.25, 0.16]]) {
      for (const cents of [-7, 7]) {
        const o = c.createOscillator(), g = c.createGain(); o.type = 'sine'; o.frequency.value = f; o.detune.value = cents
        g.gain.value = lvl; o.connect(g); g.connect(lp); o.start(n2); o.stop(n2 + 4)
      }
    }
  } catch { /* silent intro */ }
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
addEventListener('scroll', () => top.classList.toggle('solid', scrollY > 30), { passive: true })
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
      <div class="dl-head"><span class="dl-poster"><img src="/api/art/${seriesId}/poster" alt="" onerror="this.remove()"></span><div class="dl-ht"><b id="dst">Download ${esc(name)}</b><span>Flix gets it ready, so episodes start instantly.</span></div></div>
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
      const size = (b) => (b >= 1e10 ? Math.round(b / 1e9) : (b / 1e9).toFixed(1)) + ' GB'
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
          ? (space.room <= 0 ? 'The server is out of storage right now, so nothing new can download until some is freed.' : `This needs about ${size(need)} but the server only has about ${size(space.room)} to spare. Choose less.`)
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
    document.body.appendChild(m)
    const end = (v) => { m.remove(); done(v) }
    $('#pc', m).onclick = () => end(false)
    $('#pok', m).onclick = () => end(true)
    m.addEventListener('click', (e) => { if (e.target === m) end(false) })
    m.addEventListener('keydown', (e) => { if (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') { e.preventDefault(); end(false) } })
    const size = (b) => b >= 1e12 ? (b / 1e12).toFixed(b >= 1e13 ? 0 : 1).replace(/\.0$/, '') + ' TB' : (b >= 1e10 ? Math.round(b / 1e9) : (b / 1e9).toFixed(1)) + ' GB'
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
      const list = $('#spl', m)
      if (!r.shows.length) { list.innerHTML = `<div class="sp-none">Nothing can safely go yet: everything here is still seeding, or someone is partway through it.</div>`; ((fits && $('#pok', m)) || $('#pc', m)).focus({ preventScroll: true }); return }
      list.innerHTML = `<div class="sp-h">${fits ? 'Room made. More you could clear' : 'Top picks to remove'}</div>` + r.shows.map((x, i) => `<div class="sp-item" data-i="${i}">
          <span class="sp-pic"><img src="/api/art/${x.seriesId}/poster" alt="" onerror="this.remove()"></span>
          <span class="sp-t"><b>${esc(x.name)}</b><small>${x.tier === 'watched' ? 'Everyone has watched it' : `Done seeding · Flix can fetch it again${x.waiting.length ? ` · not watched yet by ${esc(x.waiting.join(', '))}` : ''}`}</small><small class="sp-sz">${size(x.bytes)} · ${eps(x.episodes)}</small></span>
          ${r.canFree ? `<button type="button" class="btn sm" data-rm="${i}">Remove</button>` : ''}</div>`).join('')
        + (r.canFree ? '' : '<div class="sp-none">Ask a grown-up to remove one of these.</div>')
      list.querySelectorAll('[data-rm]').forEach((b) => b.onclick = async () => {
        const x = r.shows[+b.dataset.rm], row = b.closest('.sp-item')
        b.disabled = true; b.textContent = 'Removing…'
        try {
          const res = await api('/api/space/free', { seriesId: x.seriesId, tier: x.tier })
          row.classList.add('gone')
          flashNote(`${x.name} removed · ${size(res.freed)} freed`)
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
    document.body.appendChild(m)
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
    app.innerHTML = `<div class="auth-wrap"><form class="auth"><div class="brand">${I.logo}<span>Flix</span></div>
      <h1 style="text-align:center">${needsSetup ? 'Create the admin account' : 'Welcome back'}</h1>
      <input class="field" name="name" placeholder="Username" autocomplete="username" value="${esc(signinHint)}" required>
      <input class="field" name="password" type="password" placeholder="${needsSetup ? 'Password' : 'Password (kids leave this empty)'}" autocomplete="${needsSetup ? 'new-password' : 'current-password'}" ${needsSetup ? 'required minlength="8" aria-describedby="pwh"' : ''}>${needsSetup ? '<p class="dim sm auth-hint" id="pwh">At least 8 characters. You add the rest of the family after this, in Settings.</p>' : ''}
      <button class="btn primary" style="width:100%">${needsSetup ? 'Create account' : 'Sign in'}</button><div class="err" id="err" role="alert"></div></form></div>`
    // OK on the username moves on to the password rather than submitting half a form (a remote's keyboard ends with OK).
    const nameIn = $('input[name=name]'), passIn = $('input[name=password]')
    nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && nameIn.value.trim() && !passIn.value) { e.preventDefault(); passIn.focus() } })
    // A television starts on the first empty field, so typing can begin straight away.
    if (isTv) (nameIn.value ? passIn : nameIn).focus()
    $('form').onsubmit = async (e) => {
      e.preventDefault()
      const f = new FormData(e.target)
      try {
        await api(needsSetup ? '/api/signup' : '/api/login', { name: f.get('name'), password: f.get('password') })
        me = (await api('/api/me')).user; await rememberProfile(); markPicked(); goHome()
      } catch (err) { $('#err').textContent = err.message; const f = $('form.auth'); f.classList.remove('shake'); void f.offsetWidth; f.classList.add('shake') }
    }
  }
}

/* ---------- home ---------- */
/** Who a star score came from: IMDb when OMDb had it, else TMDB's or TVmaze's own audience score. */
const SCORE_NAME = { imdb: 'IMDb', tmdb: 'TMDB', tvmaze: 'TVmaze' }
const tile = (s, i) => `<a class="tile rise" style="--i:${Math.min(i, 12)}" href="#/series/${s.id}">${art(s.poster, s.name)}${s.hasNew ? '<span class="new-badge upd">New episode</span>' : s.isNew ? '<span class="new-badge">New</span>' : ''}<div class="tt">${esc(s.name)}</div>${s.score || s.leechers ? `<div class="ts">${[s.score ? `<span class="star" title="Rating">★ ${s.score.toFixed(1)}</span>` : '', s.leechers ? `${s.leechers} leeching` : ''].filter(Boolean).join(' · ')}</div>` : ''}</a>`
const contTile = (c, i) => `<button class="tile rise" style="--i:${Math.min(i, 12)}" data-s="${c.seriesId}" data-season="${c.season ?? ''}" data-label="${esc(c.label)}">
  <div style="position:relative">${art(c.poster, c.series)}${c.next ? '' : `<div class="prog"><b style="width:${pct(c.position, c.duration)}%"></b></div>`}</div><div class="tt">${esc(c.series)}</div><div class="ts">${c.next ? 'Up next · ' : ''}${esc(c.label)}</div></button>`

/** A season pack others have finished that will be removed in a few days unless someone keeps it. */
const leavingTile = (l, i) => {
  const days = Math.max(1, Math.ceil((l.leavesAt - Date.now() / 1000) / 86400))
  return `<a class="tile rise" style="--i:${Math.min(i, 12)}" href="#/series/${l.seriesId}">${art(l.poster, l.series)}<div class="tt">${esc(l.series)}</div><div class="ts">${esc(l.label)} · leaves in ${days} day${days === 1 ? '' : 's'}</div></a>`
}
function rowShell(inner, cls = '', attrs = '') {
  return `<div class="rowwrap"><button class="arrow l" aria-label="Scroll left">${I.back}</button><div class="row-scroll${cls ? ' ' + cls : ''}"${attrs}>${inner}</div><button class="arrow r" aria-label="Scroll right">${I.next}</button></div>`
}
const rowOf = (items, html) => rowShell(items.map(html).join(''))

/* ---------- the Queue: what to resume, what is downloaded, and what to watch next ---------- */
/** The show to resume, wide: its banner (its poster when it has none), a play button, and how much is left. */
const wideTile = (c, i) => {
  const left = c.next ? 'Up next' : `${Math.max(1, Math.ceil(((c.duration || 0) - (c.position || 0)) / 60))} min left`
  return `<button class="tile wide rise" style="--i:${Math.min(i, 12)}" data-s="${c.seriesId}" data-season="${c.season ?? ''}" data-label="${esc(c.label)}">
  <div class="poster ph" style="--h:${hue(c.series)}"><span class="ph-t">${esc(c.series)}</span><img class="fade" loading="lazy" src="/api/art/${c.seriesId}/banner" alt="" onload="this.classList.add('in')" onerror="if(this.dataset.f){this.remove()}else{this.dataset.f=1;this.src='${esc(c.poster)}'}">
    <span class="wide-pill">${left}</span><span class="wide-play">${I.play}</span>${c.next ? '' : `<div class="prog"><b style="width:${pct(c.position, c.duration)}%"></b></div>`}</div>
  <div class="tt">${esc(c.series)}</div><div class="ts">${esc(c.label)}</div></button>`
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
  root.querySelectorAll('.rowwrap').forEach((w) => {
    const sc = $('.row-scroll', w), l = $('.arrow.l', w), r = $('.arrow.r', w)
    l.onclick = () => sc.scrollBy({ left: -sc.clientWidth * 0.85, behavior: smooth() })
    r.onclick = () => sc.scrollBy({ left: sc.clientWidth * 0.85, behavior: smooth() })
    const edges = () => { const end = sc.scrollLeft + sc.clientWidth >= sc.scrollWidth - 8; l.classList.toggle('off', sc.scrollLeft < 8); r.classList.toggle('off', end); w.classList.toggle('more', !end) }
    // Once a frame at most: a swipe fires scroll far more often than that, and each call reads the row's layout.
    let queued = false
    sc.addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; edges() }) } }, { passive: true }); edges()
    // Rows already on screen use the normal rise; rows further down cascade in when scrolled to.
    if (io && w.getBoundingClientRect().top > innerHeight * 0.9) { w.classList.add('reveal'); io.observe(w); const h = w.previousElementSibling; if (h?.matches('h2.sec')) { h.classList.add('rv'); io.observe(h) } }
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

async function homeView(q, local = false) {
  const [list, cont, home, leaving] = await Promise.all([
    q ? api('/api/series?q=' + encodeURIComponent(q) + (local ? '&local=1' : '')) : { series: [] },
    q ? { items: [] } : api('/api/continue'),
    q ? { hero: null, sections: [] } : api('/api/home'),
    q ? { items: [] } : api('/api/leaving').catch(() => ({ items: [] })),
  ])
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
        <h1 class="rise" style="--i:1">${esc(s.name)}</h1><div class="hmeta rise" id="hmeta" style="--i:2"></div><p class="hov rise" id="hov" style="--i:2"></p>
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
    if (!q && !queue && home.picked) html += `<h2 class="sec">Picked for you</h2>${rowOf(home.picked, tile)}`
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
      for (const [i, sec] of home.sections.entries()) if (!(queue?.used === 'section' && i === 0)) html += `<h2 class="sec">${esc(sec.title)}</h2>${rowOf(sec.series, tile)}`
      // Discover: the whole library, behind the few rows picked above. The filters are a fetch each rather than a page of
      // their own, so a filtered view cannot be lost to a Back press and the router needs no new route for it.
      // Discover: the whole library, behind the rows picked above, as a row per genre in trending order on a band of its own,
      // so it reads as a different place from the rows above it. Filled by one request once the page is up.
      html += `<section id="disc" class="disc-band"><div class="disc-head"><h2 class="disc-title">Discover</h2><span class="disc-sub">Trending in every genre</span></div><div id="discrows"><div class="disc-wait" aria-hidden="true"></div></div></section>`
      if (!home.sections.length && !home.myList?.length && !home.because && !home.picked) html += `<div class="empty fill">${home.checking ? `Checking ${home.checking} show${home.checking === 1 ? '' : 's'} with BroadcasTheNet. Only English-language shows whose whole first season is available are listed, so this fills in over the next few minutes.` : 'Nothing here yet. The home screen shows rows of ten from HBO, Crave, Showcase, Netflix, Disney+, Apple TV+ and Paramount+ as Flix learns which service each show is on; search finds everything else.'}</div>`
    }
    html += '</div>'
    app.innerHTML = html
    wireRows(app)
    const drows = $('#discrows')
    if (drows) fetch('/api/discover?rows=1').then((r) => (r.ok ? r.json() : null)).catch(() => null).then((d) => {
      if (!drows.isConnected) return
      if (!d) { drows.innerHTML = '<div class="empty">Could not read the library just now.</div>'; return }
      // What the Queue already holds is not offered again here, as before; a row left with too little to scroll is dropped.
      const rows = (d.rows ?? []).map((r) => ({ ...r, series: r.series.filter((x) => !inQueue.has(x.id)) })).filter((r) => r.series.length >= 3)
      const disc = $('#disc')
      if (!rows.length) { if (disc && !disc.hidden) { disc.hidden = true; centerFills() } return }
      drows.innerHTML = rows.map((r) => `<h2 class="sec">${esc(r.genre)}</h2>${rowOf(r.series, tile)}`).join('')
      wireRows(drows)
    })
    wireLeavingPrompt()
    const tb = $('#tobrowse'); if (tb) tb.onclick = () => { try { sessionStorage.setItem('flix.toDisc', '1') } catch { /* ignore */ } }
    let toDisc = false; try { toDisc = sessionStorage.getItem('flix.toDisc') === '1'; sessionStorage.removeItem('flix.toDisc') } catch { /* ignore */ }
    if (!q && toDisc) requestAnimationFrame(() => $('#disc')?.scrollIntoView({ block: 'start', behavior: 'instant' }))
    // A television left alone on the home screen shows the top shows' artwork after a while, one at a time, instead of
    // rows of stills for ever. Any input ends it; it never runs at all with reduced motion turned on.
    artShow?.stop?.()
    const art = (artShow = artSlideshow([...(featured ? [featured] : []), ...(home.sections || []).flatMap((sec) => sec.series), ...(home.picked ?? []), ...(home.myList ?? [])]))
    const beforeCleanup = cleanup
    cleanup = () => { beforeCleanup?.(); art?.stop?.(); if (artShow === art) artShow = null }
    const hs = !q && featured
    // A remote starts on the billboard's Watch now: one press of OK plays, one press of Down goes to the first row.
    if (isTv && hs && !document.activeElement?.closest?.('#app')) $('.hero .btn.primary')?.focus({ preventScroll: true })
    if (hs) backdrop($('#hbd'), `/api/art/${hs.id}/banner`, `/api/art/${hs.id}/poster`)
    if (hs) {
      const stopTrailer = heroTrailer($('.hero'), hs.id)
      if (stopTrailer) { const prev = cleanup; cleanup = () => { prev?.(); stopTrailer() } }
    }
    // The billboard's details and its episode come from the show itself, after the page has drawn: the row data has no
    // summary, and Play should start the same episode the show page's Resume would.
    if (hs) api('/api/series/' + hs.id).then(({ series: sd, episodes, current: told }) => {
      const current = freshCurrent(hs.id, told)
      if (!$('#hwatch')) return
      const bits = [sd.rating && sd.rating !== 'Unrated' ? `<span class="chip">${esc(sd.rating)}</span>` : '', sd.score ? `<span class="star">★ ${esc(sd.score.toFixed(1))}</span>` : '', sd.year ? `<span>${sd.year}</span>` : '', sd.genres?.length ? `<span>${esc(sd.genres.slice(0, 3).join(' · '))}</span>` : '']
      $('#hmeta').innerHTML = bits.filter(Boolean).join('')
      $('#hov').textContent = sd.overview || ''
      const { resume, hero: ep } = nextEpisode(episodes, current)
      if (ep) { const w = $('#hwatch'); w.href = playHref(hs.id, ep); $('span', w).textContent = `${resume ? 'Resume' : 'Play'} ${epShort(ep)}` }
    }).catch(() => {})
  }, { key })
}

/* ---------- telling YouTube who is asking ----------
   Since 2025 YouTube refuses an embedded player that cannot say which site it is on: no Referer, and the player shows
   error 153 ("video player configuration error") instead of the trailer. The page's own Referrer-Policy (index.html and
   the server's header) makes sure the browser sends the site's origin; these say the same thing inside the player's own
   parameters, as YouTube's player API asks, so a WebView or proxy that drops the header still names the site. */
const ytIdentity = () => ({ origin: location.origin, widget_referrer: location.origin + '/' })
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
const TRAILER_SOUND_IN_MS = 1800, TRAILER_SOUND_OUT_MS = 420, TRAILER_VOLUME = 100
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
    if (dead || document.hidden) return
    let ids
    try { ids = (await api(`/api/trailer/${seriesId}`)).ids } catch { return }
    if (dead || !ids?.length) return
    try { await ytApi() } catch { return }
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
    player = new YT.Player('htp', { videoId: ids[0], host: 'https://www.youtube-nocookie.com',
      playerVars: { ...ytIdentity(), autoplay: 1, mute: 1, controls: 0, disablekb: 1, fs: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3, cc_load_policy: 0 },
      events: {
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
        onError: (e) => { say(e?.data); next() },
      } })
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
    // A player that has shown no picture is not going to: put it away rather than leave an invisible one running under the billboard.
    watch = setTimeout(() => { if (!shown) { say(null); gone() } }, 15000)
  }
  const onVis = () => { if (document.hidden) { sound?.cancel(); try { player?.mute?.(); player?.pauseVideo?.() } catch { /* not ready */ } } else follow() }
  function gone() { sound?.cancel(); sound = null; settling?.(); settling = null; clearTimeout(watch); watch = null; hero.classList.remove('tr-on'); if (shown) { shown = false; trailerStopped() } try { player?.destroy?.() } catch { /* already gone */ } player = null; box?.remove(); box = null }
  return () => { dead = true; clearTimeout(timer); io?.disconnect(); document.removeEventListener('visibilitychange', onVis); document.removeEventListener(PREVIEW_EVENT, onPreview); gone() }
}


/* ---------- press and hold a show ---------- */
/**
 * On the home page, press and hold a show -- a finger on a phone, the remote's OK button on the TV, the mouse button on a
 * computer -- and its trailer plays about two seconds after the press began. While it is held the poster sinks in a little
 * and a light gathers round its edge, and the trailer is already loading, unseen, under the poster; when the hold completes
 * it pops: on the TV and a computer the card springs open to 16:9 where it stands in its row (the tiles
 * beside it move aside), and on a phone the trailer leaps out of the poster into a card centred on the screen. Let go sooner
 * and it is an ordinary press: the show opens.
 * Once open, the trailer just plays -- no controls, nothing of YouTube's, looping rather than ending -- until it is pressed
 * again (which opens the show's page) or you go somewhere else (another show, a scroll, Back), when it snaps shut to its poster.
 * One player at a time, made only once a hold has completed. Trailers come from YouTube (the privacy-friendly nocookie host),
 * so it is the Profile page's "Play trailer previews" switch that turns them off; never in a hidden tab.
 */
/** How long a show is held before its card springs open. With the open (PREVIEW_GROW_MS) the trailer is on screen two
    seconds after the press began. */
const PREVIEW_HOLD_MS = 1300
/** How far into a press it is clearly a hold and not a tap: the trailer starts loading under the poster then, so that it is
    already moving when the hold completes and the card opens in one movement instead of popping, waiting, then growing. */
const PREVIEW_PREP_MS = 200
/** A highlighted show that has been rested on this long says how to play its trailer (a pill under the poster). */
const PREVIEW_HINT_MS = 3000
/** A player that has shown no moving picture by now is not going to: the card puts its light out and stays a poster. */
const PREVIEW_GIVE_UP_MS = 10000
/** How long the card takes to spring open to 16:9 (the width transition in style.css, .7s): the picture is shown once it has. */
const PREVIEW_GROW_MS = 700
/** The trailer goes back to its start this close to its end, before YouTube can draw its replay mark or end screen over it. */
const PREVIEW_END_TRIM_S = 1.2
/** Puts away a trailer a hold opened, if there is one (Android's Back, see pageBack); true when it did. Set by tilePreviews. */
let previewBack = () => false
/** Where a hold plays a trailer: the home page (and its search results), nowhere else. */
const onHome = () => !location.hash || /^#\/?(\?|$)/.test(location.hash)
/**
 * The grown card is wider than the poster it was, so at the right-hand end of a row its far edge is past what the row shows.
 * Bring the row round to it once, after the width has finished growing -- never on a frame, and instantly on a television,
 * where a smooth scroll under the remote's own movement reads as a stutter.
 */
function revealGrown(t) {
  const row = t.closest?.('.row-scroll')
  if (!row) return
  setTimeout(() => {
    if (!t.isConnected || !t.classList.contains('pv-grow')) return
    const r = row.getBoundingClientRect(), b = t.getBoundingClientRect(), pad = 12
    const dx = b.right > r.right - pad ? b.right - r.right + pad : b.left < r.left + pad ? b.left - r.left - pad : 0
    if (dx) row.scrollBy({ left: dx, behavior: isTv || rmq.matches ? 'instant' : 'smooth' })
  }, PREVIEW_GROW_MS + 40)
}
/** On a phone the trailer does not grow inside its row: a 357 px card in a grid of 134 px posters wrapped onto a line of its
    own (or past the screen's edge), so it lifts out instead and plays in a card centred on the screen. */
const pvFloatMq = matchMedia('(max-width: 640px)')
/** Trailer ids per show, asked for once a page load: the lead-up asks ahead, so the player can be made the moment it ends. */
const trailerIds = new Map()
const trailerIdsOf = (id) => {
  if (!trailerIds.has(id)) trailerIds.set(id, api(`/api/trailer/${id}`).then((r) => r?.ids ?? []).catch((e) => { trailerIds.delete(id); throw e }))
  return trailerIds.get(id)
}
function tilePreviews() {
  let timer = null, pre = null, tile = null, stage = null, player = null, seq = 0, giveUp = null, playing = false, settling = null, glow = null, showT = null, endWatch = null, sound = null
  /** Whether the billboard has been asked to step aside (PREVIEW_EVENT): from the moment a hold begins until it is put away,
      so on a television its player has let go of the video decoder before this one is made. */
  let asideAsked = false
  const stepAside = (on) => { if (asideAsked === on) return; asideAsked = on; document.dispatchEvent(new CustomEvent(PREVIEW_EVENT, { detail: { on } })) }
  /** The show whose hold has completed: its trailer is opening or playing, and pressing it again opens its page. */
  let opened = null
  /** Set by prepare once its player exists: called when the hold completes, to open the card (see prepare). */
  let arm = null
  const noTrailer = new Set()
  /** How long the picture takes to go before the card snaps back: a beat, so the video is never seen squeezed. */
  const PREVIEW_OUT_MS = 140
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
  const pop = (t) => { t._pvSink?.cancel(); t._pvSink = null; anim($('.poster', t), [{ scale: 0.93 }, { scale: 1.08, offset: 0.38 }, { scale: 0.985, offset: 0.72 }, { scale: 1 }], { duration: 620, easing: 'cubic-bezier(.2,.7,.3,1)' }) }
  const land = (t) => anim($('.poster', t), [{ scale: 1 }, { scale: 0.95, offset: 0.4 }, { scale: 1.015, offset: 0.75 }, { scale: 1 }], { duration: 420, easing: 'ease-out' })
  /** Back to the poster: the poster comes back over the picture, the sound eases out, and the card snaps shut; the player is
      torn down once it is unseen and silent. */
  const close = () => {
    clearTimeout(timer); timer = null
    clearTimeout(pre); pre = null
    clearTimeout(giveUp); giveUp = null
    clearTimeout(showT); showT = null
    clearInterval(endWatch); endWatch = null
    seq++
    settling?.(); settling = null
    dimGlow()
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
      setTimeout(() => { oldSound?.cancel(); try { oldPlayer?.destroy?.() } catch { /* already gone */ } (oldStage._wrap ?? oldStage).remove() }, TRAILER_SOUND_OUT_MS + 80)
    } else try { oldPlayer?.destroy?.() } catch { /* already gone */ }
    if (playing) { playing = false; trailerStopped() }
    stepAside(false)
    const t = tile
    tile = null
    if (!t) return
    unsink(t)
    clearTimeout(t._pvShrink)
    if (t.classList.contains('pv-grow')) t._pvShrink = setTimeout(() => shrink(t), wasLive ? PREVIEW_OUT_MS : 0)
    else if (oldStage?._wrap) setTimeout(() => land(t), 200) // the lifted card snaps back into its poster, and it lands
  }
  /** The card springs open to 16:9 where it stands; the tiles beside it move aside and the row keeps its height. */
  const grow = (t) => {
    const poster = $('.poster', t)
    clearTimeout(t._pvShrink) // opened again before it had begun to come back: it simply stays open
    if (!poster || t.classList.contains('pv-grow')) return
    // A poster card holds the height it has now while it widens to 16:9 (see style.css), rather than dipping to a 16:9 box
    // of its old width first. A wide card is 16:9 already and keeps its shape.
    if (!t.classList.contains('wide')) { clearTimeout(t._pvHold); t.style.setProperty('--pv-h', poster.offsetHeight + 'px'); t.classList.add('pv-hold') }
    t.classList.add('pv-grow')
    // The Queue sizes its own card, not the tile inside it (168 or 300 px in style.css), so the card grows too or the tile
    // would grow out of it and over its neighbours.
    const card = t.parentElement
    if (card?.classList.contains('qcard')) card.classList.add('pv-grow')
    t.closest('.row-scroll')?.classList.add('pv-row')
    revealGrown(t)
  }
  /** Snap shut: the width comes back quickly (style.css), and the poster gives a little click as it lands. */
  const shrink = (t) => {
    t.classList.remove('pv-grow', 'pv-live'); if (t.parentElement?.classList.contains('qcard')) t.parentElement.classList.remove('pv-grow'); t.closest?.('.row-scroll')?.classList.remove('pv-row')
    setTimeout(() => land(t), 240)
    // The picture keeps the height it had until the width has finished coming back: given its 2:3 shape back at once, a
    // card still 448 wide is 672 tall for a moment, and the row and everything under it bounced down and up again.
    if (t.classList.contains('pv-hold')) { clearTimeout(t._pvHold); t._pvHold = setTimeout(() => { if (!t.classList.contains('pv-grow')) { t.classList.remove('pv-hold'); t.style.removeProperty('--pv-h') } }, 400) }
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
  }
  const dimGlow = () => { const g = glow; glow = null; if (!g) return; g.classList.add('out'); setTimeout(() => g.remove(), 500) }
  const popGlow = () => { const g = glow; glow = null; if (!g) return; g.classList.add('pop'); setTimeout(() => g.remove(), 900) }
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
  document.addEventListener('focusin', (e) => { const t = e.target.closest?.('#app .tile'); if (t) warm(t) })
  document.addEventListener('pointerover', (e) => { if (e.pointerType === 'mouse') { const t = e.target.closest?.('#app .tile'); if (t) warm(t) } }, { passive: true })
  /** A hold begins: the poster sinks in and the light gathers while the trailer loads under it; when the hold completes,
      `commit` is called and the card opens. */
  const charge = (t, commit) => {
    hideHint()
    close()
    if (!holdable(t)) return false
    warm(t)
    tile = t
    const id = idOf(t), mine = ++seq
    stepAside(true)
    sink(t)
    lightGlow(t, PREVIEW_HOLD_MS)
    // Once it is clearly a hold and not a tap, the trailer starts loading, unseen, under the poster. A show with no trailer
    // puts its light out early, and letting go then is an ordinary press.
    pre = setTimeout(() => { pre = null; prepare(t, id, mine) }, PREVIEW_PREP_MS)
    timer = setTimeout(() => {
      timer = null
      if (mine !== seq) return
      opened = t
      pop(t)
      try { navigator.vibrate?.(15) } catch { /* not offered */ }
      commit?.()
      arm?.() // not ready yet: prepare arms itself when it is, since `opened` is set
    }, PREVIEW_HOLD_MS)
    return true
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
    const quit = () => { if (mine === seq) close() }
    if (!t.isConnected || !allowed(id)) return quit()
    let ids
    try { ids = await trailerIdsOf(id) } catch { previewNote('ids', id); return quit() }
    if (mine !== seq) return
    if (!ids?.length) { noTrailer.add(id); previewNote('none', id); return quit() }
    try { await ytApi() } catch { previewNote('script', id); return quit() }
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
    stage.innerHTML = '<span id="pvt"></span><span class="pv-veil"></span>'
    const art = $('img', poster), veil = $('.pv-veil', stage)
    const float = !isTv && pvFloatMq.matches
    const artUrl = art?.currentSrc || art?.src ? `url("${String(art.currentSrc || art.src).replace(/"/g, '%22')}")` : ''
    // Lifted out on a phone, the box is 16:9 from the start, so the trailer's own still covers it (the poster under it if that fails).
    if (float) veil.style.backgroundImage = [`url("/api/art/${id}/trailer")`, artUrl].filter(Boolean).join(', ')
    else if (artUrl) veil.style.backgroundImage = artUrl
    else veil.style.background = getComputedStyle(poster).background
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
    /** The card opens out: once the hold has completed and the picture is moving, whichever comes last. */
    const growNow = () => { if (grownAt || !committed || !moving) return; grownAt = Date.now(); if (!float) grow(t) }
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
    const next = () => { if (++n < ids.length) { cur = ids[n]; said = false; try { player.loadVideoById({ videoId: ids[n] }) } catch { close() } } else close() }
    /** One line per attempt, on the error YouTube reported or when the wait runs out with no picture (see trailerDiag). */
    const say = (code) => { if (said) return; said = true; trailerDiag('preview', cur, code, pstate()) }
    /** It plays until it is pressed or left: near its end it goes back to the start rather than stopping. */
    const again = () => { try { player?.seekTo?.(0, true); player?.playVideo?.() } catch { close() } }
    /** Shown once it has played for a moment AND the card has finished opening out, so the picture fades into a still box. */
    const live = () => { settling = null; ready = true; reveal() }
    const reveal = () => {
      if (mine !== seq || playing || showT || !ready || !committed || !grownAt) return
      clearTimeout(giveUp); giveUp = null
      showT = setTimeout(() => {
        showT = null
        if (mine !== seq) return
        playing = true; t.classList.add('pv-live'); myStage.classList.add('pv-live'); myStage._wrap?.classList.add('pv-live'); popGlow(); trailerStarted()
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
        // Back to the start a moment before the end, so the last thing seen is the trailer and not YouTube's replay mark.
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
      giveUp = setTimeout(() => { if (mine === seq && !playing) { say(null); close() } }, PREVIEW_GIVE_UP_MS)
      if (float) leap()
      growNow(); reveal()
    }
    arm = commitNow
    if (opened === t) commitNow() // the hold completed while this was still loading
    player = new YT.Player('pvt', { videoId: ids[0], host: 'https://www.youtube-nocookie.com',
      playerVars: { ...ytIdentity(), autoplay: 1, mute: 1, controls: 0, disablekb: 1, fs: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3, cc_load_policy: 0 },
      events: {
        // The player is never somewhere the remote can land: keys sent into it would stop reaching Flix's own navigation.
        onReady: (e) => { e.target.mute(); if (mine === seq) sound = trailerSound(e.target); try { e.target.getIframe?.()?.setAttribute('tabindex', '-1') } catch { /* fine */ } try { e.target.playVideo() } catch { /* not ready */ } },
        // Playing: the card opens out now, and the picture is revealed once it has played for a moment, so YouTube's
        // play/pause mark never shows (see ytSettled). Ended: back to the start. Paused by something else: put away.
        onStateChange: (e) => {
          last = e.data
          if (mine !== seq) return
          if (e.data === 2 && sound?.refused()) return // the browser would not have sound yet: carry on silently
          if (e.data === 1) { moving = true; growNow(); reveal(); if (!playing && !ready) settling ??= ytSettled(player, () => last, live) }
          else if (e.data === 0) { if (playing) again(); else close() }
          else if (e.data === 2 && playing) close()
        },
        onError: (e) => { say(e?.data); next() },
      } })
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
  /** Let go (or moved) before the hold completes: no trailer. The click that follows, if any, opens the show as usual. */
  const abandon = () => { if (press && !opened) close(); endPress() }
  const startPress = (t, x, y, via) => {
    held = null
    if (onOpened(t)) { press = null; return } // pressing the open trailer: the click will open its page
    press = { t, x, y, via, at: Date.now() }
    if (!charge(t, () => { if (via !== 'key') held = t; endPress() })) press = null
  }
  const moved = (x, y) => { if (press && press.via !== 'key' && Math.hypot(x - press.x, y - press.y) > 10) abandon() }

  // A finger.
  document.addEventListener('touchstart', (e) => {
    const t = e.touches.length === 1 ? tileOf(e) : null
    if (t) { const { clientX: x, clientY: y } = e.touches[0]; startPress(t, x, y, 'touch') }
    else { abandon(); held = null; if (opened && !onOpened(e.target)) close() }
  }, { passive: true })
  document.addEventListener('touchmove', (e) => { const p = e.touches[0]; if (p) moved(p.clientX, p.clientY) }, { passive: true })
  document.addEventListener('touchend', () => { if (press?.via === 'touch') abandon() }, { passive: true })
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
  document.addEventListener('pointerup', (e) => { if (e.pointerType === 'mouse' && press?.via === 'mouse') abandon() })
  // Captured on the document, so neither the link nor a tile's own onclick sees the click that ends a hold -- and a press of
  // the open trailer opens the show's page (a Continue Watching card would otherwise start the episode).
  document.addEventListener('click', (e) => {
    if (held) { held = null; e.preventDefault(); e.stopPropagation(); return }
    if (opened && opened.contains(e.target)) { e.preventDefault(); e.stopPropagation(); toShow(opened) }
  }, true)
  // A held show is not something to drag, nor to open the long-press menu for ("Open in new tab" would cover the trailer).
  document.addEventListener('dragstart', (e) => { if (tileOf(e)) e.preventDefault() })
  document.addEventListener('contextmenu', (e) => { if (held || press || opened || (e.pointerType !== 'mouse' && tileOf(e))) e.preventDefault() })

  // The remote: OK held on a show. Its press would open the show on the way down, so that is held back, and given back on
  // the way up if it was let go before the hold completed. OK on the open trailer opens the show's page.
  const isOk = (e) => e.key === 'Enter' || e.key === 'Select' || e.keyCode === 23
  document.addEventListener('keydown', (e) => {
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
    if (!isOk(e) || press?.via !== 'key') return
    const t = press.t
    e.preventDefault()
    abandon()
    if (t.isConnected) t.click()
  }, true)
  // The highlight moving to anything else is going somewhere else, too.
  document.addEventListener('focusin', (e) => { if ((opened || press) && e.target !== (opened ?? press?.t)) { endPress(); close() } })

  previewBack = () => { if (!opened && !stage) return false; endPress(); close(); return true }
  addEventListener('wheel', () => { if (opened || stage) close() }, { passive: true })
  // Only once there is a player: moving the remote's highlight to another row scrolls the page.
  addEventListener('scroll', () => { if (stage && !stage._wrap) close() }, { passive: true })
  addEventListener('hashchange', () => { endPress(); close(); hideHint() })
  document.addEventListener('visibilitychange', () => { if (document.hidden) { endPress(); close() } })
}
tilePreviews()

/* ---------- the idle sit-back slideshow ---------- */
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
  box.innerHTML = [0, 1].map(() => '<div class="arts-l"><i class="arts-bg"></i><img class="arts-p" alt=""><b class="arts-t"></b></div>').join('')
  const lay = [...box.querySelectorAll('.arts-l')]
  const warm = new Map()
  let n = 0, front = 1, idle = null, hold = null, on = false, stopped = false, armedAt = 0, misses = 0

  /** The next picture, fetched now: the change is then only a fade, and the server sees one request per slide. */
  const preload = (s) => {
    if (warm.has(s.id)) return
    const im = new Image()
    im.src = `/api/art/${s.id}/poster`
    warm.set(s.id, im)
    if (warm.size > 4) { const [oldest] = warm.keys(); if (oldest !== s.id) warm.delete(oldest) }
  }
  const draw = () => {
    const s = show[n], back = 1 - front, el = lay[back], img = $('img', el)
    const wide = `/api/art/${s.id}/banner`
    $('.arts-bg', el).style.backgroundImage = `url("/api/art/${s.id}/poster")`
    $('b', el).textContent = s.name || ''
    // Wide art first, filling the screen and drifting from right to left the way a television idles. A show with no wide
    // picture of its own falls back to its poster, held in the middle as before -- a portrait poster stretched across the
    // whole screen is a smear, so the two look deliberately different rather than one being a bad copy of the other.
    img.dataset.fb = '0'
    img.className = 'arts-p'
    // One picture that 404s (a show with no artwork) or 401s (a session that has expired on a television left idle) must
    // not walk the whole list at network speed for ever: a run of failures with no picture in between takes the
    // slideshow away. A poster that does arrive clears the count, so one missing poster among the others is not a run.
    // The count is NOT reset here, in draw(): that reset was what made the run impossible to complete.
    img.onload = () => { misses = 0 }
    img.onerror = () => {
      if (!on) return
      // The wide picture is missing: the poster is still worth showing, in the middle of the screen.
      if (img.dataset.fb === '0') { img.dataset.fb = '1'; img.className = 'arts-p contain'; img.src = `/api/art/${s.id}/poster`; return }
      clearTimeout(hold)
      n = (n + 1) % show.length
      if (++misses > show.length) { misses = 0; hide(); return } // nothing to show at all: leave the page alone
      draw()
    }
    img.src = wide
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
      try { await fetch('/api/progress', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(next), keepalive: true, cache: 'no-store' }) } catch { /* the next write carries the position anyway */ }
      const took = Date.now() - t0
      if (took > 5000) clog('slowapi', {}, { path: '/api/progress', ms: took, waiting: progressWaiting.size })
    }
    progressBusy = null
  })())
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
const epShort = (e) => (e.season != null && e.episode != null ? `S${e.season}:E${e.episode}` : e.label)
const playHref = (id, e) => `#/play/${id}/${e.season ?? 'x'}/${encodeURIComponent(e.label)}`
/** Minutes left in a part-watched episode, or 0 when it has not been started (or is done). */
const minsLeft = (e) => (e.position > 30 && !e.watched && e.duration ? Math.max(1, Math.ceil((e.duration - e.position) / 60)) : 0)

async function seriesView(id) {
  // Straight from the player, its last position may still be on its way: give it a moment to land (see saveProgress).
  await progressSettled(3000)
  const { series, episodes, leavesAt, current: told } = await api('/api/series/' + id)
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
    
    app.innerHTML = `<section class="s-hero"><div class="bd" id="sbd"></div><div class="s-in pad">${art(series.poster, series.name)}
      <div class="s-meta"><h1 class="rise">${esc(series.name)}</h1>
      <div class="line rise" style="--i:1"><span class="chip" id="rchip" title="${series.source === 'imdb' ? 'From IMDb' : series.source === 'tmdb' ? 'From TMDB' : 'No rating known'}">${esc(series.rating || 'Unrated')}</span>${series.score ? `<span title="${esc(SCORE_NAME[series.scoreSource] ?? 'IMDb')} rating"><span class="star">★ ${esc(series.score.toFixed(1))}</span> ${esc(SCORE_NAME[series.scoreSource] ?? 'IMDb')}</span>` : ''}${series.year ? `<span>${series.year}</span>` : ''}<span>${episodes.length} episode${episodes.length === 1 ? '' : 's'}</span>${keys.length > 1 ? `<span>${keys.length} seasons</span>` : ''}${series.genres.length ? `<span>${esc(series.genres.slice(0, 3).join(' · '))}</span>` : ''}${leavesAt ? `<span class="chip" title="Others have finished it; it is removed from the server unless you press play">Leaving in ${Math.max(1, Math.ceil((leavesAt - Date.now() / 1000) / 86400))} day${Math.ceil((leavesAt - Date.now() / 1000) / 86400) <= 1 ? '' : 's'}</span>` : ''}
        </div>
      <div class="rise" style="--i:2;display:flex;flex-wrap:wrap;gap:10px;align-items:center">
        ${hero ? `<button class="btn primary" id="hp">${I.play} ${started ? 'Resume' : 'Play'} ${esc(epShort(hero))}${minsLeft(hero) ? `<span class="btn-sub">${minsLeft(hero)} min left</span>` : ''}</button>` : `<span class="dim">Nothing is available to play right now.</span>`}
        ${episodes.some((e) => e.available) ? `<button class="btn" id="sdl" title="Have Flix download this show so every episode starts instantly">${I.dl} <span>Download</span></button>` : ''}
        <span class="thumbs" role="group" aria-label="Rate this show"><button class="btn icon-thumb" id="tu" aria-label="Thumbs up" title="I like this" aria-pressed="${series.vote === 1}">${I.up}</button><button class="btn icon-thumb" id="td" aria-label="Thumbs down" title="Not for me" aria-pressed="${series.vote === -1}">${I.down}</button></span>
        </div></div></div></section>
      <div class="pad">${series.overview ? `<p class="summary">${esc(series.overview)}</p>` : ''}
      <div class="eps-head"><h2 class="sec">Episodes</h2><span class="hdl-btns"><span class="eps-sum" id="epsum"></span></span></div><div class="pills" role="tablist" aria-label="Seasons">${keys.map((k) => { const list = seasons.get(k), seen = list.every((e) => e.watched || !e.available) && list.some((e) => e.watched), here = curKey !== null && k === curKey && !seen; return `<button class="pill" role="tab" data-k="${k}" aria-selected="${k === cur}"${seen ? ' title="Watched"' : here ? ' title="You are watching this season"' : ''}>${k === 'x' ? 'Episodes' : 'Season ' + k}${seen ? '<span class="pill-ck" aria-label="watched"> ✓</span>' : here ? '<i class="pill-dot" aria-hidden="true"></i>' : ''}</button>` }).join('')}</div><div class="eps" id="eps"></div>
      ${series.trailerId || series.cast.length ? `<div class="s-extra${series.trailerId && series.cast.length ? ' two' : ''}">${series.trailerId ? `<section><h2 class="sec">Trailer</h2><div class="trailer" id="tr"><button class="tr-play" id="trb" aria-label="Play trailer on YouTube">${series.trailerThumb ? `<img class="tr-thumb fade" src="${esc(series.trailerThumb)}" alt="" onload="this.classList.add('in')" onerror="this.remove()">` : ''}${I.play}<span>Watch trailer</span></button></div></section>` : ''}
      ${series.cast.length ? `<section><h2 class="sec">Cast</h2><div class="cast">${series.cast.map((c) => `<div class="actor"${isTv ? ' tabindex="0"' : ''}><span class="ph" style="--h:${hue(c.name)}">${esc(c.name[0])}${c.photo ? `<img class="fade" loading="lazy" src="${esc(c.photo)}" alt="" onload="this.classList.add('in')" onerror="this.remove()">` : ''}</span><b>${esc(c.name)}</b><small>${esc(c.role)}</small></div>`).join('')}</div></section>` : ''}</div>` : ''}</div>`
    backdrop($('#sbd'), `/api/art/${id}/banner`, `/api/art/${id}/poster`, series.trailerThumb)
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
        return `<span class="dlb srv" role="button" tabindex="0" title="Download to Flix" aria-label="Download ${esc(e.label)} to Flix">${I.dl}</span>`
      }
      if (canSave(e)) return `<span class="dlb" role="button" tabindex="0" title="Save to this device to watch offline" aria-label="Save to this device to watch offline">${I.phoneDl}</span>`
      return `<span class="dlb ready" role="img" title="Ready on Flix" aria-label="Ready on Flix">${I.check}</span>`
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
        flashNote(`Downloading ${e.label} to Flix`)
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
    const pollServer = () => {
      if (pollT) return
      pollT = setInterval(async () => { await refreshEps(); if (!alive || !episodes.some(goingOf)) { clearInterval(pollT); pollT = null } }, 4000)
    }
    const saveEp = (e) => dl.start({ seriesId: +id, season: e.season, label: e.label, title: e.title, seriesName: series.name },
      () => api('/api/watch', { seriesId: +id, season: e.season ?? null, label: e.label }))
    const paint = () => {
      $('#eps').innerHTML = (seasons.get(cur) ?? []).map((e, i) => `<button class="ep rise" style="--i:${Math.min(i, 14)}" data-i="${i}" ${e.available ? '' : 'disabled'}>
        <span class="thumb">${e.still ? `<img class="fade" loading="lazy" src="${esc(e.still)}" alt="" onload="this.classList.add('in')" onerror="this.remove()">` : ''}<span class="play">${I.play}</span>${e.position > 30 && !e.watched ? `<span class="bar"><b style="width:${pct(e.position, e.duration)}%"></b></span>` : ''}</span>
        <span class="etxt"><span class="en">${e.title ? `${e.episode ?? ''}${e.episode !== null ? '. ' : ''}${esc(e.title)}` : esc(e.label)}</span>
          <span class="es">${((rest) => (e.title ? `<span class="elab">${esc(e.label)}${rest ? ' · ' : ''}</span>` : '') + rest)([minsLeft(e) ? `<b class="eleft">${minsLeft(e)} min left</b>` : e.runtime ? e.runtime + ' min' : '', stateChip(e, serverGoing.has(key(e)))].filter(Boolean).join(' · '))}</span>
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
        if (old && next && old.className === next.className) { if (old.innerHTML !== next.innerHTML) old.innerHTML = next.innerHTML; if (old.title !== next.title) old.title = next.title }
        else if (old && next) old.replaceWith(next)
        else if (old) old.remove()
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
      const el = $('#epsum'); if (el) el.textContent = list.length ? `${ready} of ${list.length} ready on Flix` : ''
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
    const onDl = async () => { for (const m of await dl.list()) saved.add(m.id); if (alive) paintDl() }
    let alive = true
    addEventListener('flix-dl', onDl)
    cleanup = () => { alive = false; clearInterval(pollT); removeEventListener('flix-dl', onDl) }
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
      const giveUp = () => { tr.innerHTML = `<div class="tr-fail">This trailer can’t be played here. <a href="${search}" target="_blank" rel="noopener noreferrer">Find it on YouTube</a></div>` }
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

/* ---------- still watching? ----------
   Up next moves on by itself, and a viewer who has fallen asleep would have it open episode after episode all night --
   each one not on the box yet fetched from BTN and held to its seeding rules. So episodes that started themselves are
   counted, and any key, click or touch at all sets the count back to nothing; after ten in a row with nobody touching
   anything, the eleventh asks first. */
const STILL_WATCHING_AFTER = 10
let autoRun = 0
for (const ev of ['keydown', 'pointerdown', 'touchstart', 'wheel']) addEventListener(ev, () => { autoRun = 0 }, { capture: true, passive: true })

/* ---------- player ---------- */
/** One language however the file spells it: "en", "eng" and "English" are the same track language. */
const AUDIO_LANG = { en: 'eng', english: 'eng', ja: 'jpn', japanese: 'jpn', jp: 'jpn', es: 'spa', spanish: 'spa', fr: 'fre', fra: 'fre', french: 'fre', de: 'ger', deu: 'ger', german: 'ger', it: 'ita', ko: 'kor', kr: 'kor', zh: 'chi', zho: 'chi', pt: 'por', ru: 'rus' }
const audioLang = (l) => { const k = String(l || '').toLowerCase(); return AUDIO_LANG[k] || k }
/**
 * Which of a file's audio tracks to play for a wanted language: -1 when the first track already is that language (or
 * none is), so nothing is restarted. A commentary track is never picked over the programme itself.
 */
function pickAudio(tracks, want) {
  if (!tracks?.length || !want) return -1
  const w = audioLang(want), is = (t) => audioLang(t.lang) === w
  if (is(tracks[0])) return -1
  const ok = tracks.filter((t) => is(t) && !/commentary/i.test(t.label || ''))
  const t = ok.find((t) => t.default) || ok[0]
  return t ? tracks.indexOf(t) : -1
}

/** Per-device preferences (volume, subtitle and audio language). Quietly does nothing when storage is blocked. */
const store = {
  get(k, d) { try { const v = localStorage.getItem('flix.' + k); return v === null ? d : JSON.parse(v) } catch { return d } },
  set(k, v) { try { localStorage.setItem('flix.' + k, JSON.stringify(v)) } catch { /* private mode */ } },
}

/**
 * Say what the family needs to hear; the technical text is kept for the admin. "Isn't ready yet" is only ever said about
 * an episode that really is still on its way: it used to be the answer to every failure, the picture dropping on an
 * episode that had been on the disk for a week included, which sent people off to wait for something already there.
 */
function friendly(msg, onDisk = false) {
  if (/out of storage|low on storage/i.test(msg)) return 'The server is out of storage right now. Ask whoever runs Flix to free up some space.'
  if (/went wrong playing this/i.test(msg)) return 'This episode stopped playing. Try again and it carries on from where it stopped.'
  if (!onDisk && /nobody is sharing|no other source|timed out|seeders|metadata|swarm|not downloading/i.test(msg)) return 'This episode isn’t ready to play yet. Try again in a little while, or pick something else.'
  if (/ffmpeg|ffprobe|transcode|timed out|not downloading|did not answer|took too long|segment/i.test(msg)) return 'Flix couldn’t open this episode just now. Try again.'
  return msg
}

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


/**
 * Picture size. Saved per device: 'auto', 'orig', or a height (720, 480) the server converts to on the fly. Auto plays the
 * original and steps down a size when the picture keeps stalling (see watchQuality); the size it stepped to is kept while
 * the app stays open, so the next episode on the same slow connection does not start by stalling all over again.
 */
const qSetting = () => store.get('quality', 'auto')
let autoQuality = 0
const qAsk = () => { const s = qSetting(); return s === 'auto' ? autoQuality : s === 'orig' ? 0 : Number(s) || 0 }

/** "S01E03" reads as "E03" in a short note, the way it is said out loud; anything else is left alone. */
const ICON = {
  nextEp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 5v14"/><path d="M6 6l9 6-9 6z" fill="currentColor"/></svg>',
  back10: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" stroke="none">10</text></svg>',
  fwd10: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" stroke="none">10</text></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/></svg>',
  flag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.2v13.6a.9.9 0 0 0 1.37.77l10.6-6.8a.9.9 0 0 0 0-1.54L9.37 4.43A.9.9 0 0 0 8 5.2Z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6.4" y="4.8" width="4" height="14.4" rx="1.5"/><rect x="13.6" y="4.8" width="4" height="14.4" rx="1.5"/></svg>',
  fill: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3.5H3.5V9M15 3.5h5.5V9M9 20.5H3.5V15M15 20.5h5.5V15"/></svg>',
  // The same four corners turned inward: back from the car's maximized picture to the picture beside its panel.
  unfill: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 9H9V3.5M20.5 9H15V3.5M3.5 15H9v5.5M20.5 15H15v5.5"/></svg>',
}

/**
 * Android Auto plays the sound late: it goes out through the phone's audio and the car's own buffering, while the picture
 * is the screen copied straight across, so the lips move before the words arrive. Nothing can make the sound early, so the
 * picture is held back instead: frames are copied off the <video> as it plays and drawn onto a canvas over it `delay` ms
 * later. The element's own captions are under the canvas, so the ones for the frame on screen are drawn with it. A delay
 * of 0 takes the canvas away and shows the element itself.
 */
function carPicture(getV) {
  const cv = document.createElement('canvas'), cue = document.createElement('div')
  cv.className = 'p-delay'; cue.className = 'p-carcue'; cv.hidden = cue.hidden = true
  const g = cv.getContext('2d')
  const frames = [] // { at: when it was copied, t: its time in the episode, b: the picture }, oldest first
  let delay = 0, raf = 0, lastT = -1, lastAt = 0, busy = false, shown = null, cueText = ''
  const drop = () => { for (const f of frames.splice(0)) f.b.close(); shown = null; lastT = -1 }
  // Where the picture goes on the canvas, as the element would place it (fitted, or cropped to fill).
  const fit = (v) => {
    const dpr = devicePixelRatio || 1, W = Math.round(cv.clientWidth * dpr), H = Math.round(cv.clientHeight * dpr)
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; shown = null }
    if (!v.videoWidth || !v.videoHeight || !W || !H) return null
    const s = (v.style.objectFit === 'cover' ? Math.max : Math.min)(W / v.videoWidth, H / v.videoHeight)
    return { w: Math.max(1, Math.round(v.videoWidth * s)), h: Math.max(1, Math.round(v.videoHeight * s)) }
  }
  const draw = (f, v) => {
    g.clearRect(0, 0, cv.width, cv.height)
    g.drawImage(f.b, (cv.width - f.b.width) / 2, (cv.height - f.b.height) / 2)
    const tr = [...v.textTracks].find((x) => x.mode === 'showing')
    const text = tr?.cues ? [...tr.cues].filter((c) => c.startTime <= f.t && c.endTime > f.t).map((c) => (c.text || '').replace(/<[^>]*>/g, '')).join('\n') : ''
    if (text !== cueText) { cueText = text; cue.textContent = text; cue.hidden = !text }
  }
  const tick = () => {
    raf = requestAnimationFrame(tick)
    const v = getV()
    if (!v) return
    const now = performance.now()
    // A new picture on the element, copied at most ~30 times a second, one copy at a time.
    if (!busy && v.readyState >= 2 && v.currentTime !== lastT && now - lastAt > 30) {
      const r = fit(v)
      if (r) {
        const t = lastT = v.currentTime
        busy = true; lastAt = now
        createImageBitmap(v, { resizeWidth: r.w, resizeHeight: r.h, resizeQuality: 'medium' })
          .then((b) => { if (raf && frames.length < 90) frames.push({ at: now, t, b }); else b.close() })
          .catch(() => {}).finally(() => { busy = false })
      }
    }
    // The newest copy that has waited long enough goes up; anything older than it is done with.
    let i = -1
    for (let k = 0; k < frames.length && frames[k].at + delay <= now; k++) i = k
    if (i < 0) return
    for (const f of frames.splice(0, i)) f.b.close()
    if (frames[0] !== shown) { shown = frames[0]; draw(shown, v) }
  }
  const stop = () => { cancelAnimationFrame(raf); raf = 0; drop(); cueText = ''; cue.hidden = true }
  return {
    /** Puts the canvas over the element in `box` (the player replaces the element, and the box with it, as it goes). */
    mount(box) { if (box && cv.parentNode !== box) { drop(); box.append(cv, cue) } },
    set(ms) {
      delay = ms
      const on = ms > 0 && typeof createImageBitmap === 'function' && !!g
      cv.hidden = !on
      if (on && !raf) raf = requestAnimationFrame(tick)
      else if (!on) stop()
    },
    stop,
  }
}

/**
 * The opening every episode gets: the Flix logo pops in and streaks of light fly out from behind it. An episode already on
 * the box keeps it until the picture starts; one still to fetch drops it as soon as /api/watch says so, uncovering the
 * framed wait screen underneath. A television gets fewer streaks and no blending: its WebView has the decoder to start.
 */
function warpIntro() {
  if (rmq.matches) return `<div class="p-intro still" id="pintro" aria-hidden="true"><i class="pi-glow"></i><span class="pi-logo">${I.logo.replace(/fxl-/g, 'fxi-')}</span></div>`
  const warm = ['rgba(255,61,113,.9)', 'rgba(255,107,74,.9)', 'rgba(255,150,90,.85)', 'rgba(255,90,140,.85)', 'rgba(255,220,200,.9)']
  const n = isTv ? 56 : 140
  let fx = ''
  for (let i = 0; i < n; i++) {
    const t = 1 + Math.random() * 1.2, first = i < n / 2
    fx += `<i style="--a:${(Math.random() * 360).toFixed(1)}deg;--h:${(1.5 + Math.random() * 4.5).toFixed(1)}px;--w:${(14 + Math.random() * 34).toFixed(1)}vmax;--c:${warm[i % warm.length]};--t:${t.toFixed(2)}s;--d:${(first ? .45 + Math.random() * .25 : .45 + Math.random() * t).toFixed(2)}s"></i>`
  }
  return `<div class="p-intro" id="pintro" aria-hidden="true"><i class="pi-glow"></i><div class="pi-fx">${fx}</div><i class="pi-flash"></i><span class="pi-logo">${I.logo.replace(/fxl-/g, 'fxi-')}</span></div>`
}
function playView(seriesId, season, label) {
  label = decodeURIComponent(label)
  return () => {
    app.innerHTML = `<div class="player" id="pl">
      <div class="p-top"><button class="icon-btn" id="pback" aria-label="Back">${I.back}</button>
        <span class="p-mark" aria-hidden="true">${I.logo}</span><span class="p-rate" id="prate" hidden></span>
        ${isCar ? '' : `<div class="p-title"><b id="pt">${esc(label)}</b><span id="pe"></span></div>`}<span class="sp"></span>
        <button class="icon-btn p-report" id="rep" aria-label="Something’s wrong with this" title="Something’s wrong? Try another source" hidden>${ICON.flag}</button>
        <span class="chip" id="q" style="color:#fff;border-color:rgba(255,255,255,.3)" hidden></span></div>
      <div id="vw"></div>
        <button class="p-skip" id="pskip" hidden>Skip intro ${I.next}</button>
        <div class="p-resume p-still" id="pstill" hidden><span id="pstt"></span><div class="actions"><button class="btn primary" id="pstg">${I.play} Continue</button><button class="btn" id="pstn">Stop</button></div></div>
        <div class="p-resume p-ask" id="pask" hidden><span id="pakt"></span><div class="actions"><button class="btn primary" id="paky">Always skip</button><button class="btn" id="pakn">Not now</button></div></div>
        <div class="p-resume" id="presume" hidden><span id="prt"></span><div class="actions"><button class="btn primary" id="prgo">${I.play} Resume</button><button class="btn" id="prso">Start over</button></div></div>
        <div class="p-info" id="pinfo" hidden><span class="p-info-show" id="pis"></span><div class="p-info-h"><b id="pit"></b><span class="p-info-rate" id="pir" hidden></span></div><p class="p-info-m" id="pim" hidden></p><p class="p-info-o" id="pio" hidden></p><div class="p-info-c" id="pic" hidden></div></div>
        <div class="p-spin" id="pspin" hidden aria-hidden="true"><i class="ring"></i></div>
        <div class="p-ctl" id="pctl">
          ${isCar ? `<div class="p-title"><b id="pt">${esc(label)}</b><span id="pe"></span></div>` : ''}
          ${isCar ? '<div class="p-sync" id="psync"><span>Sound delay</span><button class="p-btn" id="psyncm" aria-label="Show the picture sooner">−</button><b id="psyncv"></b><button class="p-btn" id="psyncp" aria-label="Hold the picture back longer">+</button></div>' : ''}
          ${isCar ? '' : `<div class="p-eps" id="peps" hidden><button class="p-btn p-ep next" id="pnext" aria-label="Next episode"><span class="p-ep-t"><small>Next episode</small><b></b></span>${ICON.nextEp}</button></div>`}
          <div class="p-seek" id="pseek" role="slider" tabindex="0" aria-label="Seek" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="p-tip" id="ptip" hidden><i class="p-tipshot" id="ptipimg" aria-hidden="true"></i><b id="ptipt">0:00</b></div><div class="p-rail"><i class="p-have" id="phave"></i><i class="p-buf" id="pbuf"></i><i class="p-fill" id="pprog"></i><i class="p-dot" id="pdot"></i></div></div>
          <div class="p-row"><div class="p-l"><span class="p-time" id="ptime">0:00</span><span class="p-ends" id="pends"></span></div>
            <div class="p-c"><button class="p-btn" id="pbw" aria-label="Back 10 seconds">${ICON.back10}</button><button class="p-btn big" id="ppp" aria-label="Play">${ICON.play}</button><button class="p-btn" id="pfw" aria-label="Forward 10 seconds">${ICON.fwd10}</button></div>
            <div class="p-r"><span class="p-time" id="pdur">0:00</span>
              <div class="p-menu"><button class="p-btn" id="aud" aria-label="Audio language" aria-haspopup="true" hidden>${ICON.audio}</button></div>
              <div class="p-menu"><button class="p-btn cc" id="pq" aria-label="Quality" aria-haspopup="true" hidden></button></div>
              <div class="p-sub"><button class="p-btn sub" id="psubm" aria-label="Subtitles a quarter of a second earlier" hidden>−</button><div class="p-menu"><button class="p-btn cc" id="pcc" aria-label="Subtitles" aria-pressed="false" hidden>CC</button><b class="p-subv" id="psubv" hidden aria-live="polite"></b></div><button class="p-btn sub" id="psubp" aria-label="Subtitles a quarter of a second later" hidden>+</button></div>
              <button class="p-btn" id="pfull" aria-label="Fill the screen">${ICON.fill}</button></div></div>
        </div>
      <div class="p-wait intro" id="wait">${warpIntro()}<div class="p-art" id="part" aria-hidden="true"></div><div class="mark" aria-hidden="true"><i class="aura"></i><i class="ripple"></i><i class="ripple r2"></i><span class="mark-lift">${I.logo.replace(/fxl-/g, 'fxp-')}<i class="sweep"></i></span></div><div class="p-under"><div class="p-frame" id="pframe" aria-hidden="true"></div><div class="p-title" id="ptitle"><b id="ptb"></b><span id="pts"></span></div><div id="msg" role="status"></div><div class="p-why" id="psub" hidden></div><div class="p-now" id="pnow" hidden><div class="p-bar" id="pbar"><i id="pfill"></i></div><div class="p-eta"><span id="peta"></span><button class="p-more" id="pmore" type="button" aria-expanded="false" hidden>Details</button></div><div class="p-stats" id="pstats" hidden></div></div><div class="p-glass" id="pwhile" hidden><b id="pwt"></b><p id="pwo"></p><div class="p-hint" id="phint" aria-hidden="true"></div></div><button class="btn" id="cnc" hidden>Cancel</button></div></div></div>`
    flixSting()
    const INTRO_MS = 4000, introAt = Date.now()
    let holding = false, holdT = null
    /**
     * The viewer pressed pause, and nothing but the viewer pressing play may start the picture again. The <video> carries
     * `autoplay`, and every reload of its source (a recovery, a quality step-down, a seek that had to be restarted, hls.js
     * re-attaching after a decoder error) resets the element's autoplay latch -- so a paused show used to start playing on
     * its own the moment the reloaded source had buffered enough. While this is set the element's autoplay is off and the
     * player's own play() calls stand down.
     */
    let userPaused = false
    let userActAt = 0, selfAt = 0 // when the viewer last pressed play/pause, and when this player last reloaded its own source
    const userPause = () => { if (!v) return; userActAt = Date.now(); userPaused = true; v.autoplay = false; v.pause(); clog('userpause') }
    const userPlay = () => { if (!v) return Promise.resolve(); userActAt = Date.now(); userPaused = false; v.autoplay = true; clog('userplay'); return v.play() }
    top.hidden = true
    const pl = $('#pl')
    // This opening of the player, in the log: an id for every line it sends, and its state at the moment of each one.
    const openedAt = Date.now(), pid = Math.random().toString(36).slice(2, 8)
    let closeWhy = 'navigated away'
    const bufAhead = () => { try { for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.2 && v.currentTime <= v.buffered.end(i)) return Math.round((v.buffered.end(i) - v.currentTime) * 10) / 10 } catch { /* none */ } return 0 }
    logPlayer = { pid, state: () => ({
      series: +seriesId, season, label, torrent: play?.torrentId ?? null, file: play?.fileIndex ?? null, mode: info?.mode ?? null, family: sourceFamily(),
      quality: info?.quality ?? null, convert: convertPic, t: v ? Math.round(v.currentTime * 10) / 10 : null, dur: v && Number.isFinite(v.duration) ? Math.round(v.duration) : null,
      rs: v?.readyState ?? null, ns: v?.networkState ?? null, paused: v ? v.paused : null, ahead: v ? bufAhead() : null, started, holding, userPaused,
      sinceOpenMs: Date.now() - openedAt, hidden: document.hidden,
    }) }
    clog('open', {}, { from: (playerOrigin || '').slice(0, 60) })
    // In the car the player takes the whole screen, the corner under the car's own buttons included: the picture stays clear
    // of them and the panel beside it starts below them (see html.car in style.css, and FlixScreen for the other half).
    if (isCar) try { window.FlixCar?.immersive(true) } catch { /* an older app */ }
    // After the rest of this view's declarations (fill, wake) exist, so paint() can read them.
    Promise.resolve().then(() => { wirePlayer(); loadMeta() })
    let alive = true, hls = null, timer = null, haveT = null, idleT = null, cdT = null, subT = null, syncT = null, v = null
    // How far the box has got cutting this file's pieces, when it is still doing so: read by the status loop, spent by
    // coldGrace in attach. null: nothing is being made for this file.
    let buildNow = null
    // The number of the last /info ask: an older answer than that one is thrown away rather than filling `info` in (see loadInfo).
    let infoSeq = 0
    // The nudge on the subtitles: the number this play has been given (0 means the measurement speaks for itself), the timer
    // that takes a zero readout away again, and the two flags that keep a held button to one request at a time.
    let subOff = 0, offT = null, offBusy = false, offAgain = false
    let meta = null
    let play = null, info = null, t0 = Date.now(), tries = 0, started = false, prefetched = false, lastSave = 0
    let fileRetry = false
    // This device could not decode the file as it is: from then on, for this episode, /info is asked for a converted picture.
    let convertPic = false
    // A play that never starts on a file that is all here: asked again once (see attach).
    let stuckT = null, stuckRetried = false
    // An element whose source is taken away on purpose reports an error for it: that one is ours, not playback's.
    let ignoreError = false
    // While the TV has the show the phone must stay silent: no local player, no local play keys.
    /**
     * The warp opening hands over to the wait screen (a first fetch, a slow start): the streaks die away while the big logo
     * glides up and shrinks onto the wait screen's own logo, and only then does the rest of the screen come in under it.
     * `now` (an error, a stall after the picture ran) drops it on the spot.
     */
    function introOff(now = false) {
      const x = $('#pintro'), w = $('#wait')
      if (!x || x.classList.contains('off')) return
      x.classList.add('off')
      const done = () => { w?.classList.remove('intro'); x.remove() }
      const lg = $('.pi-logo', x), mk = w && [...w.children].find((c) => c.classList.contains('mark'))
      if (now || !lg || !mk || rmq.matches) { if (now) done(); else { w?.classList.remove('intro'); setTimeout(() => x.remove(), 650) } return }
      const a = lg.getBoundingClientRect(), b = mk.getBoundingClientRect()
      if (!a.width || !b.width) { done(); return }
      const dx = b.left + b.width / 2 - (a.left + a.width / 2), dy = b.top + b.height / 2 - (a.top + a.height / 2)
      lg.style.animation = 'none'; lg.style.opacity = '1'
      x.classList.add('morph')
      requestAnimationFrame(() => requestAnimationFrame(() => { lg.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(${b.width / a.width})` }))
      // Landed: the wait screen's own logo takes over in the same spot (its glow fading up), and the rest of the screen
      // comes in -- its entrances run from here, as nothing under the opening was drawn before.
      setTimeout(() => {
        if (!x.isConnected) return
        mk.classList.add('from-intro'); w.classList.remove('intro')
        x.classList.add('landed'); setTimeout(() => x.remove(), 450)
      }, 820)
    }
    // An episode already on the box keeps the opening (the logo and its rays) until the picture starts, however long that
    // takes: the download screen is only for an episode that is really being fetched (see begin and showWaiting). An error
    // still drops the opening for its message (fail).
    let frameTr = null // stops the first download's trailer (startWhileYouWait)
    function revealWait(settled = false) {
      const layer = $('#wait')
      frameTr?.(settled || isTv)
      // The opening fades with the layer and is then gone for good: a stall later brings back the wait screen, not the show.
      setTimeout(() => { if (layer.classList.contains('gone')) introOff(true) }, 1300)
      // Where the logo drops to: the middle of the screen, at about the size the opening showed it.
      // Measured from where the logo rests in the layout (offsetTop), not from its drawn box: a large screen draws it a
      // little bigger while it waits, and that box put the landing below the middle.
      const mk = [...layer.children].find((c) => c.classList.contains('mark')), W = layer.clientWidth, H = layer.clientHeight
      if (mk?.offsetWidth && mk.offsetParent === layer) {
        mk.style.setProperty('--drop', Math.round(H / 2 - (mk.offsetTop + mk.offsetHeight / 2)) + 'px')
        mk.style.setProperty('--grow', (Math.min(240, Math.max(120, Math.min(W, H) * .19)) / mk.offsetWidth).toFixed(2))
      }
      layer.classList.add('gone')
      // On a television the logo is taken away at once rather than playing its drop over the first second of the picture:
      // that second is when the TV's chip is starting the video decoder, so an animation there stuttered and the mark
      // hung over a show that was already playing. The black still lifts with it in the same frame. A layer with no logo
      // left (an error took it) simply goes.
      if (settled || isTv) layer.classList.add('settled')
      else if (!mk) layer.classList.add('settled')
      pl.classList.add('live') // the logo leaves the top bar with the wait screen
      // The fade-out hands the layer over to `visibility: hidden` by a delayed transition, and a TV's WebView sometimes never
      // finishes one -- the mark and the black were left up over the picture. So the layer is settled by the clock as well.
      setTimeout(() => { if (alive && layer.classList.contains('gone')) layer.classList.add('settled') }, 1300)
    }
    function restoreWait() {
      $('#wait').classList.remove('gone', 'settled')
      pl.classList.remove('live')
    }
    // The last line of defence for the logo: whatever path put the wait screen back up (a stall, a swapped source, a missed
    // `playing` event), a picture that is plainly moving takes it down. Cheap -- one read of the clock a second.
    const liveWatch = setInterval(() => {
      if (!alive || !pl.isConnected) { clearInterval(liveWatch); return }
      const layer = $('#wait')
      if (!layer || !v || layer.classList.contains('settled')) return
      // The picture is running when the element says it is playing and holds data at its playhead. A clock that went
      // FORWARD is not the test: a seek in a copied picture moves the clock backwards, and the old rule (t > seenT + 0.2)
      // then never fired again -- the logo sat over a playing episode for good (Single Ladies, 19:12).
      const moving = isPlaying(v)
      if (!moving || $('#again')) return
      // A show that is playing during the intro hold means the hold's pause did not take (or something played it since):
      // the picture is already under way behind the logo, so the hold is over now rather than when its timer says.
      if (holding) { clearTimeout(holdT); holding = false; $('#cnc').hidden = true; wake() }
      revealWait(true)
    }, 1000)
    const avoid = []
    // A television playing with nobody touching it: after the idle moment the picture gives way to the top shows'
    // artwork, panning right to left, one fading into the next -- the same slideshow the home screen idles into, but
    // started only by the player's own idle timer (manual mode), and any input at all brings the film back at once.
    let idleArt = null, artRun = 0
    // The list of shows is asked for as soon as the show is paused, so that a minute later the artwork is already
    // on its way rather than only then starting a request.
    let homeP = null
    const warmArt = () => (homeP ??= api('/api/home').catch(() => { homeP = null; return null }))
    const startIdleArt = async () => {
      const run = ++artRun
      if (idleArt) { if (run === artRun) idleArt.start(); return }
      const home = await warmArt()
      if (!home || !alive || run !== artRun) return
      idleArt = artSlideshow([...(home.sections || []).flatMap((sec) => sec.series), ...(home.picked ?? []), ...(home.myList ?? [])], { manual: true, parent: pl })
      if (run === artRun) idleArt?.start()
    }
    // The idle timer is for the show being stopped, not merely untouched: the artwork only belongs up while nothing is
    // playing (paused). The old check asked the opposite -- "is it
    // playing?" -- so the artwork slid over a show that was playing and had simply not been touched for three seconds.
    // `started` keeps it away during the loading screen, and paint() (which wakes while paused) keeps re-arming this
    // timer for as long as the show is stopped, so the artwork still arrives on a paused show left alone.
    const wake = () => { pl.classList.remove('idle'); artRun++; idleArt?.hide(); clearTimeout(idleT); idleT = setTimeout(() => { if (v && v.paused) { pl.classList.add('idle'); startIdleArt() } }, 30000); armQuiet() }
    // The bar goes away while the show plays: five seconds with no input and the top bar and the control bar fade out with
    // the cursor, and any pointer move, tap, key or remote press brings them straight back and starts the five again.
    // A class of its own -- NOT `idle`, whose timer arms the paused-state artwork slideshow: hiding the bar in the middle
    // of an episode must never start that.
    // The five seconds start at the viewer's own hand -- a tap, a pointer move, a key, a remote -- and at nothing else.
    // They used to start again on anything the player did to itself (every v.play(), the ten-second seek reload, the TV's
    // paint()), and the timer's callback gave up without leaving another one whenever it landed on a pause, a load or a
    // menu; between them the bar and the pointer stayed over a show nobody had touched for the whole episode. Now one tick
    // reads the clock: five seconds after the last input, and only while the picture is really running, the bar goes.
    let quietT = null
    let quietFrom = Date.now() // when the bar's five seconds began
    let wasRunning = false
    const QUIET_MS = 5000
    const menuOpen = () => !!pl.querySelector('.p-menu .menu:not(.out)')
    /** Nothing in the bar keeps the focus once it should be gone: the bar stays up for as long as something in it has the
        focus (so a remote can see what it is on), which used to leave it stuck on screen after a tap on CC or a pick from
        the captions list, until the viewer left the episode and came back. */
    const dropFocus = () => { const a = document.activeElement; if (a && a !== document.body && pl.contains(a)) a.blur() }
    const hideBar = () => { dropFocus(); pl.classList.add('p-quiet') }
    const showBar = () => pl.classList.remove('p-quiet')
    /** The picture is really running. Not `started`, which stays true while it is paused, and not `v.paused` alone, which is
        true of a show that has not opened yet. */
    const runningNow = () => !!v && !v.paused && started
    /** The viewer did something. With `show` left on the bar comes back; input on the picture itself passes false, because
        a tap there is the show/hide toggle and must not be undone by the bar reappearing under it. */
    const quietTouch = (show) => { quietFrom = Date.now(); if (show !== false) showBar() }
    /** The whole of the hiding, read off the clock rather than off the player: five seconds after the last input, and never
        while there is nothing running to put the bar over. Paused is a menu to read and an open list is waited out, so
        the tick keeps its own time and simply does nothing on those; the old timer stopped and left nothing armed. */
    function quietTick() {
      if (!alive) { clearInterval(quietT); quietT = null; return }
      const now = Date.now(), running = runningNow()
      // A show that starts playing starts the five seconds too: an episode opened and left alone must not begin with its
      // controls already gone (the intro hold, a resume, the first frame after the wait screen).
      if (running && !wasRunning) quietFrom = now
      wasRunning = running
      if (now - quietFrom < QUIET_MS) return
      if (!running || menuOpen()) return
      if (!pl.classList.contains('p-quiet')) hideBar()
    }
    quietT = setInterval(quietTick, 500)
    /** Bring the bar back, or keep it up, for whatever is left of the five seconds. The player calls this on its own events
        (a play, a paint, a menu closing); being no input, those can no longer start the five again, and once the five are
        up they can no longer bring the bar back either -- which is what kept it on screen for an episode at a time. */
    const armQuiet = () => { if (Date.now() - quietFrom < QUIET_MS) showBar() }
    /** A list in the bar (captions, audio) closes: the bar starts its five seconds again, and nothing in it keeps the focus
        on a touch screen, where a tapped button holds it and with it the whole bar. A remote is put back on the button that
        opened the list, so the next press goes somewhere visible. */
    const closePlayerMenu = (m, refocus) => {
      if (!m) return
      closeMenu(m)
      if (refocus && isTv) refocus.focus({ preventScroll: true }); else dropFocus()
      quietTouch() // a pick from the list is the viewer's own hand: the bar gets its five seconds again
    }
    /** Only one list is ever open over the picture. Each button used to look for an open list inside its own `.p-menu`
        only, so the audio list and the quality list could be open at the same time -- and the one underneath, opened
        first, was never closed by the pick in the other. An open list is exactly what holds the bar up (menuOpen, and
        the stylesheet's `.p-top:has(.menu)`), so the controls and the pointer then stayed over a playing show until the
        viewer left the episode. Every opener closes the rest first, through here. */
    const closeLists = () => { for (const m of pl.querySelectorAll('.p-menu .menu:not(.out)')) closePlayerMenu(m, m.parentElement?.querySelector('button')) }
    /** Leave the player for the show's page. Replaced, not pushed: Back from the show must not reopen the episode, and an
        episode reached through "Up next" must not leave the one before it in the history for Back to start playing again. */
    const leavePlayer = () => {
      const show = `#/series/${seriesId}`
      // Came from this show's page: step back to it, so the history is just as it was before the episode opened (one
      // episode replaces the next through Up next, so this is the same step however many have played).
      if (playerOrigin === show && history.length > 1) history.back()
      else location.replace(show)
    }
    // Mouse movement wakes the bar. Touch must not: a tap fires touchstart, then click, and waking on one and toggling on the other made the bar flash.
    // A pointermove with no movement of its own is not the viewer's hand -- the page's own layout changes and a synthetic
    // event can both produce one -- and counting those restarted the five seconds over and over, so the bar never went.
    pl.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && (e.movementX || e.movementY)) { quietTouch(); wake() } })
    // Touching the bar itself restarts the five seconds and shows it.
    $('#pctl').addEventListener('pointerdown', () => { quietTouch(); wake() })
    // Every other way in: a tap anywhere on the player, a finger on the picture (which only restarts the clock -- the tap's
    // own click handler decides whether the bar shows or goes), and any key or remote press, while a list or a button has
    // the focus. This is the input the hiding is measured from; nothing the player does to itself counts.
    pl.addEventListener('pointerdown', (e) => quietTouch(!e.target.closest?.('#vw')))
    pl.addEventListener('touchstart', (e) => quietTouch(!e.target.closest?.('#vw')), { passive: true })
    const onQuietKey = () => quietTouch()
    document.addEventListener('keydown', onQuietKey, true)
    wake()
    // On a phone, play in landscape: fullscreen is what lets the browser lock the orientation. Needs a tap, so it is retried on the first one.
    const touchy = matchMedia('(pointer: coarse)').matches
    let landscape = false
    const goLandscape = async () => {
      // The car's screen is the page already, and the WebView's fullscreen there is a second window it sizes wrongly.
      if (!touchy || landscape || isCar) return
      try { if (!document.fullscreenElement) await pl.requestFullscreen?.({ navigationUI: 'hide' }) } catch { /* not allowed without a tap */ }
      try { await screen.orientation?.lock?.('landscape') } catch { /* unsupported (iOS) or refused */ }
      landscape = !!document.fullscreenElement // done once truly fullscreen; until then every tap tries again
    }
    goLandscape()
    pl.addEventListener('pointerup', goLandscape)
    // Leaving the app drops the page out of fullscreen (the WebView does it on its own, sometimes only after the page is
    // already hidden), and with landscape still set nothing ever asked again: back in the app the picture sat in the
    // padded page, and the fill button only filled that box. Losing fullscreen while away, or coming back without it,
    // lets the next tap ask again.
    const lostFull = () => { if (document.hidden && !document.fullscreenElement) landscape = false }
    document.addEventListener('fullscreenchange', lostFull)

    // A list opened from the remote: the button opens it, then the focus is put on the entry already chosen (or the first),
    // because a d-pad cannot point at anything that is not focused.
    const openFromKey = (btn) => {
      if (!btn || btn.hidden) return false
      btn.click()
      const m = btn.parentElement.querySelector('.menu')
      const first = m?.querySelector('button[aria-current]') || m?.querySelector('button')
      first?.focus()
      return !!m
    }
    // A list opened with OK on a television puts the highlight on the entry already chosen, so Up and Down have a place to start.
    pl.addEventListener('click', (e) => {
      const b = isTv && e.target.closest?.('.p-menu > button')
      if (b) setTimeout(() => { const m = b.parentElement.querySelector('.menu'); (m?.querySelector('button[aria-current]') || m?.querySelector('button'))?.focus() }, 0)
    })
    // What a remote can reach on the black screen (Details and Cancel while it waits, Try again and Back when it failed) and in the top bar.
    const waitBtns = () => [...pl.querySelectorAll('#wait a[href], #wait button')].filter((x) => !x.closest('[hidden]') && x.offsetParent !== null && getComputedStyle(x).visibility !== 'hidden')
    const epBtns = () => [...pl.querySelectorAll('#peps .p-ep')].filter((x) => !x.disabled && !x.closest('[hidden]') && x.offsetParent !== null)
    const topBtns = () => [...pl.querySelectorAll('.p-top a, .p-top button')].filter((x) => !x.closest('[hidden]') && !x.closest('.menu'))
    const key = (e) => {
      if (/INPUT|SELECT|TEXTAREA/.test(e.target.tagName) || document.querySelector('.pin-modal')) return
      const k = e.key
      // On the black screen the arrows walk its buttons instead of seeking a picture that is not there: on the failure card
      // Right went 10 seconds forward instead of reaching Back. Up from the first one reaches the top bar.
      if (/^Arrow/.test(k) && e.target.closest?.('#wait') && !$('#wait').classList.contains('gone')) {
        const b = waitBtns(), i = b.indexOf(e.target.closest('a, button'))
        if (i >= 0) {
          e.preventDefault()
          const n = i + (k === 'ArrowRight' || k === 'ArrowDown' ? 1 : -1)
          if (n >= 0 && n < b.length) b[n].focus()
          else if (n < 0 && k === 'ArrowUp') topBtns()[0]?.focus()
          wake()
          return
        }
      }
      // While the up-next box is up its two buttons are what a remote is pointed at, so left and right walk between them
      // instead of seeking the picture. Enter and OK already work, because the button has the focus.
      if ((k === 'ArrowLeft' || k === 'ArrowRight') && e.target.closest?.('.p-next, .p-resume')) {
        e.preventDefault()
        const b = [...e.target.closest('.p-next, .p-resume').querySelectorAll('button')]
        const i = b.indexOf(e.target)
        if (b.length) b[(Math.max(0, i) + (k === 'ArrowRight' ? 1 : -1) + b.length) % b.length].focus()
        return
      }
      // A remote with a captions list open walks the list rather than seeking the picture underneath it. Enter picks the
      // focused entry on its own (it is a real button), and Escape or the back key closes the list again; left and right
      // still skip 10 seconds, which is what a viewer expects from them whatever has the focus.
      const open = pl.querySelector('.p-menu .menu:not(.out)')
      if (open && k !== 'Enter') {
        const items = [...open.querySelectorAll('button')]
        if (items.length && (k === 'ArrowDown' || k === 'ArrowUp')) {
          e.preventDefault()
          const i = items.indexOf(document.activeElement)
          const n = i < 0 ? (k === 'ArrowDown' ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, i + (k === 'ArrowDown' ? 1 : -1)))
          items[n].focus()
          wake()
          return
        }
        if (k === 'Escape' || k === 'BrowserBack' || k === 'GoBack') {
          e.preventDefault()
          closePlayerMenu(open, open.parentElement.querySelector('button'))
          return
        }
      }
      // The bar's buttons are walked with the arrow keys, like on any TV: up from the picture lands on play/pause, left and
      // right move along the row (back 10, play/pause, forward 10, quality, captions, fill), down returns to the picture.
      // Enter presses the highlighted button. With nothing highlighted, left and right still skip 10 seconds.
      // The previous/next episode pills are a row of their own above the seek bar: Up from the bar reaches them (next
      // first), Left and Right walk between them, Up again goes on to the top bar and Down comes back to play/pause. They
      // used to be counted as the first two buttons of the bar's row, so only Left past back-10 reached them, and a greyed
      // one at either end of the show stopped the walk dead.
      const inEps = e.target.closest?.('#peps .p-ep')
      if (inEps && (k === 'ArrowLeft' || k === 'ArrowRight')) {
        e.preventDefault()
        const b = epBtns(), n = b.indexOf(inEps) + (k === 'ArrowRight' ? 1 : -1)
        if (n >= 0 && n < b.length) b[n].focus()
        wake()
        return
      }
      if (inEps && k === 'ArrowDown') { e.preventDefault(); ($('#ppp') || e.target).focus(); wake(); return }
      if (inEps && k === 'ArrowUp') { e.preventDefault(); (topBtns()[0] || e.target).focus(); wake(); return }
      const inBar = e.target.closest?.('#pctl .p-btn') && !e.target.closest('.menu') && !inEps
      if (inBar && k === 'ArrowUp' && epBtns().length) { e.preventDefault(); const b = epBtns(); (b.find((x) => x.id === 'pnext') || b[0]).focus(); wake(); return }
      if (inBar && (k === 'ArrowLeft' || k === 'ArrowRight')) {
        e.preventDefault()
        const b = [...pl.querySelectorAll('#pctl .p-btn')].filter((x) => !x.hidden && !x.disabled && !x.closest('.menu') && !x.closest('#peps') && !x.closest('[hidden]'))
        const i = b.indexOf(e.target.closest('.p-btn'))
        const n = i + (k === 'ArrowRight' ? 1 : -1)
        if (n >= 0 && n < b.length) b[n].focus()
        wake()
        return
      }
      // The top bar (back, audio, play on a TV, something's wrong) is one row above the picture: Up from the bar reaches it,
      // Left and Right walk it, Down comes back to play/pause.
      const inTop = e.target.closest?.('.p-top') && !e.target.closest('.menu')
      if (inTop && (k === 'ArrowLeft' || k === 'ArrowRight')) {
        e.preventDefault()
        const b = topBtns(), n = b.indexOf(e.target.closest('a, button')) + (k === 'ArrowRight' ? 1 : -1)
        if (n >= 0 && n < b.length) b[n].focus()
        wake()
        return
      }
      if (inTop && k === 'ArrowDown') { e.preventDefault(); ((!$('#wait').classList.contains('gone') && waitBtns()[0]) || $('#ppp') || e.target).focus(); wake(); return }
      if (inBar && k === 'ArrowDown') { e.preventDefault(); e.target.blur(); wake(); return }
      if (k === 'ArrowUp' && !inTop && !e.target.closest?.('.menu')) {
        const up = inBar ? topBtns()[0] : e.target.closest?.('a, button') ? null : (!$('#wait').classList.contains('gone') ? (waitBtns()[0] || topBtns()[0]) : $('#ppp'))
        if (up) { e.preventDefault(); up.focus(); wake(); return }
      }
      if (k === 'ArrowDown' && !e.target.closest?.('a, button, .menu') && !$('#wait').classList.contains('gone') && waitBtns()[0]) { e.preventDefault(); waitBtns()[0].focus(); wake(); return }
      // Before there is a picture (the episode is still being found) or while a TV has it, there is nothing here to play,
      // pause or seek: only Back, which leaves.
      if (!v) {
        if (k === 'Escape' || k === 'BrowserBack' || k === 'GoBack') { e.preventDefault(); leavePlayer() }
        return
      }
      // TV remotes: OK (when no button has focus) and the play/pause, rewind and fast-forward keys work too.
      if (k === ' ' || k === 'k' || k === 'MediaPlayPause' || (k === 'Enter' && !e.target.closest?.('a, button'))) { e.preventDefault(); v.paused ? userPlay().catch(() => {}) : userPause() }
      else if (k === 'MediaPlay') { e.preventDefault(); userPlay().catch(() => {}) }
      else if (k === 'MediaPause') { e.preventDefault(); userPause() }
      // Held or pressed again and again, a skip key moves a marker along the bar with the picture for that moment over it,
      // and the picture itself jumps once, where the presses stop: one seek, not one per press.
      else if (k === 'MediaRewind' || k === 'ArrowLeft' || k === 'j') { e.preventDefault(); nudge(-10) }
      else if (k === 'MediaFastForward' || k === 'ArrowRight' || k === 'l') { e.preventDefault(); nudge(10) }
      else if (/^[0-9]$/.test(k) && !e.ctrlKey && !e.metaKey && !e.altKey && totalT()) { e.preventDefault(); setT(totalT() * Number(k) / 10) }
      else if (k === 'Home') { e.preventDefault(); setT(0) }
      else if (k === 'End') { e.preventDefault(); setT(Math.max(0, totalT() - 5)) }
      // The volume is the phone's or the television's own, from its buttons or its remote: Flix has no volume of its own.
      // On a television, up opens the captions list instead (up and down walk it once it is open, above).
      else if (k === 'z') setFill(!fill)
      else if (k === 'f') document.fullscreenElement ? document.exitFullscreen() : pl.requestFullscreen?.()
      else if (k === 'Escape' || k === 'BrowserBack' || k === 'GoBack') { e.preventDefault(); return leavePlayer() }
      wake()
    }
    // Pinch out to fill the screen (the edges are cropped a little), pinch in to fit it again; Z does the same on a keyboard. Remembered on this device.
    // object-fit rather than a zoom, so the captions stay inside the screen.
    let fill = touchy ? false : store.get('fill', false), pinch = null // phones always open fitted (nothing cropped); the button or a pinch zooms to fill
    const setFill = (on) => { fill = on; if (!touchy) store.set('fill', on); if (v) v.style.objectFit = on ? 'cover' : '' }
    // How long the picture waits for the car's sound (see carPicture), in 50 ms steps from the panel. Remembered on this phone.
    const carPic = isCar ? carPicture(() => v) : null
    let carSync = store.get('carSync', 300)
    const setCarSync = (ms) => {
      carSync = Math.max(0, Math.min(1000, Math.round(ms / 50) * 50))
      store.set('carSync', carSync)
      carPic?.set(carSync)
      if ($('#psyncv')) $('#psyncv').textContent = carSync ? (carSync / 1000).toFixed(2) + ' s' : 'Off'
    }
    // The car's maximized picture (html.car .player.car-max in style.css): on a wide car screen the picture normally sits
    // beside a panel that never fades; maximized, it fills the whole screen (cropped, never stretched) and the bar goes back
    // over it, fading as on a phone, with the rating alone at the top left (the car strip's Flix logo is Back); the button again
    // returns to the panel. Narrower car screens have no panel, and the button fills.
    let carMax = false
    const carWide = () => isCar && matchMedia('(min-aspect-ratio: 2/1)').matches
    const setCarMax = (on) => {
      carMax = on
      pl.classList.toggle('car-max', on)
      // Maximized fills the car's screen edge to edge: cropped to fit, never stretched and never letterboxed.
      if (v) v.style.objectFit = on || fill ? 'cover' : ''
      $('#pfull').innerHTML = on ? ICON.unfill : ICON.fill
      $('#pfull').setAttribute('aria-label', on ? 'Back to the panel' : 'Maximize')
      wake()
    }
    const spread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY)
    pl.addEventListener('touchstart', (e) => { if (e.touches.length === 2) pinch = { d: spread(e.touches), done: false } }, { passive: true, capture: true })
    pl.addEventListener('touchmove', (e) => {
      if (!pinch || e.touches.length !== 2) return
      e.preventDefault() // not the page's own pinch-zoom
      const k = spread(e.touches) / pinch.d
      if (!pinch.done && (k > 1.15 || k < 0.87)) { pinch.done = true; setFill(k > 1) }
    }, { passive: false, capture: true })
    pl.addEventListener('touchend', (e) => { if (e.touches.length < 2) pinch = null }, { passive: true, capture: true })
    /* ---- Flix's own player bar: the native <video controls> let the TV's WebView draw its own bar, with the scrubber off centre and no room for a caption menu ---- */
    const fmtT = (s) => {
      s = Math.max(0, Math.floor(Number(s) || 0))
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
      return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + ':' + String(sec).padStart(2, '0')
    }
    let haveFrac = 0
    // A playlist's own length can be only the part made so far (a copy still being remuxed as it downloads), so the
    // episode's length as the server probed it wins there: the bar is the whole episode, and half of it is half of it.
    const totalT = () => (info?.mode === 'hls' && Number(info?.duration) > 0 ? Number(info.duration)
      : v && isFinite(v.duration) && v.duration > 0 ? v.duration : Number(info?.duration) || 0)
    const nowT = () => (v?.currentTime || 0)
    // The viewer moved the picture on purpose: from here on its position is theirs, resume point or not (see report()).
    let userSeeked = false
    const setT = (t) => {
      t = Math.max(0, Math.min(totalT() || 1e9, t))
      userSeeked = true
      resumeOwed = 0 // the viewer chose where to be: no resume point is owed after this
      // The viewer's own move is the position from now on, including backwards: a recovery must not haul them forward again.
      held = t
      if (savedPos > t) savedPos = t
      if (v) { const was = !v.paused; v.currentTime = t; guardSeek(t, was) }
    }
    /**
     * A seek on a TV's WebView sometimes lands and then sits there: the picture frozen, or paused with nobody having pressed
     * pause. Playing again when the seek lands covers the first; a picture that is still waiting for data after a few seconds
     * is nudged (the playlist is asked to load from there), and after ten it is started again from that spot, once.
     */
    let seekGuard = 0
    function guardSeek(t, wasPlaying) {
      const id = ++seekGuard, el = v
      const live = () => id === seekGuard && alive && v === el
      // Playing on from the place it was sent to is proof enough, whatever readyState says: a TV's WebView can play a whole
      // episode at HAVE_CURRENT_DATA (2), and asking for 3 here started a perfectly good picture over ten seconds after
      // every seek, with the spinner back up for the reload.
      const going = () => el.readyState >= 3 || el.ended || (!el.paused && el.currentTime > t + 0.5)
      const resume = () => { if (live() && wasPlaying && el.paused && !holding && !userPaused) el.play().catch(() => {}) }
      el.addEventListener('seeked', resume, { once: true })
      setTimeout(() => {
        if (!live()) return
        if (going()) return resume()
        if (hls) { try { hls.startLoad(t) } catch { /* gone */ } }
        resume()
      }, 4000)
      setTimeout(() => {
        if (!live() || going() || !wasPlaying) return
        hls?.destroy(); hls = null
        releaseVideo(el)
        loadInfo(info?.audioIndex ?? 0, t).catch((e) => fail(e.message))
      }, 10_000)
    }
    // Skip presses not yet sent to the picture (see wirePlayer, where the picture over the bar is drawn for them).
    let pendingT = null
    let nudge = (d) => setT(nowT() + d)
    function syncBar() {
      // While a finger is down the bar shows where the finger is, not where the film is: without this the timeupdate tick
      // would drag the bar back to the playback position under the finger four times a second. The same while skip
      // presses are being gathered.
      if ($('#pseek')?.classList.contains('on') || pendingT != null) return
      const d = totalT(), t = nowT(), pct = d ? Math.min(100, (t / d) * 100) : 0
      if (!$('#pprog')) return
      $('#pprog').style.width = pct + '%'; $('#pdot').style.left = pct + '%'
      $('#ptime').textContent = fmtT(t); $('#pdur').textContent = d ? '−' + fmtT(Math.max(0, d - t)) : '0:00'
      // When it would finish if it carried on now: worth a glance on a paused show, so it is there whichever state it is in.
      const ends = d && d - t > 30 ? `Ends ${new Date(Date.now() + (d - t) * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''
      if ($('#pends') && $('#pends').textContent !== ends) $('#pends').textContent = ends
      $('#pseek').setAttribute('aria-valuenow', String(Math.round(pct)))
      // The range the playhead is in, not the last one: after a seek the last range is somewhere else entirely.
      try {
        const b = v?.buffered
        if (b?.length && d) { let end = t; for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) >= end) end = b.end(i); $('#pbuf').style.width = Math.min(100, (end / d) * 100) + '%' }
      } catch { /* nothing buffered yet */ }
      // How much of the file is on the box. A finished episode has all of it, so the whole bar is open to seek in.
      $('#phave').style.width = Math.round(haveFrac * 1000) / 10 + '%'
      pl.classList.toggle('whole', haveFrac >= 1)
    }
    /** Playing or paused: which button to show, and whether the pause panel and the dimmed frame are up. */
    function paint() {
      const paused = (!v || v.paused) && !holding
      pl.classList.toggle('paused', paused)
      $('#ppp').innerHTML = paused ? ICON.play : ICON.pause
      $('#ppp').setAttribute('aria-label', paused ? 'Play' : 'Pause')
      $('#pfull').setAttribute('aria-pressed', String(carWide() ? carMax : fill))
      if (paused) { wake(); if (bigScreen()) warmArt() }
      fillPause()
      syncBar()
    }
    /** What you are watching, centre-left over the dimmed frame while paused: the episode's title with its age
        rating beside it, the episode's own description under that, then the cast. Only once playback has really
        started -- the loading screen must never show it. */
    function fillPause() {
      const card = $('#pinfo')
      if (!card) return
      const paused = (!v || v.paused) && !holding
      const show = paused && started
      card.hidden = !show
      // While this card is up it says what is playing, so the top bar's own title steps aside rather than say it twice.
      pl.classList.toggle('pinfo-up', show)
      if (!show) return
      const s = meta?.series
      const showName = play?.seriesName || s?.name || ''
      const head = play?.episodeTitle ? `${play.title} · ${play.episodeTitle}` : (play?.title || showName)
      if ($('#pit').textContent !== head) $('#pit').textContent = head
      const sn = head === showName ? '' : showName
      $('#pis').textContent = sn; $('#pis').hidden = !sn
      const rate = s?.rating && s.rating !== 'Unrated' ? s.rating : ''
      const r = $('#pir'); r.hidden = !rate; r.textContent = rate
      const ep = meta?.episodes?.find((e) => e.label === play?.title && e.season === (season === 'x' ? null : +season))
      const desc = ep?.overview || s?.overview || ''
      $('#pio').textContent = desc; $('#pio').hidden = !desc
      // Score, year and genres, then how long is left and when it would finish if resumed now.
      const left = totalT() - nowT()
      const bits = [Number(s?.score) ? `★ ${Number(s.score).toFixed(1)}` : '', s?.year || '', (s?.genres ?? []).slice(0, 3).join(' · '),
        left > 30 ? `${Math.round(left / 60)} min left · ends ${new Date(Date.now() + left * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''].filter(Boolean)
      $('#pim').textContent = bits.join('  ·  '); $('#pim').hidden = !bits.length
      // The top five, which fit on one line at every size: the card is never a second row of faces taller, and so it never
      // has to find its centre again as pictures arrive or fail.
      const cast = (s?.cast ?? []).filter((c) => c.photo).slice(0, 5)
      // Only rebuilt when the people change: every pause repaints the card, and a fresh row would jump back to its start.
      // Each face has its place before its picture arrives and fades in when it does, rather than popping in.
      const pic = $('#pic'), faces = cast.map((c) => `<span class="p-cast"><img src="${esc(c.photo)}" alt="" decoding="async" onload="this.classList.add('in')" onerror="this.closest('.p-cast').style.display='none';this.closest('.p-info-c').onscroll?.()"><b>${esc(c.name)}</b>${c.role ? `<em>${esc(c.role)}</em>` : ''}</span>`).join('')
      if (pic.dataset.faces !== faces) { pic.innerHTML = faces; pic.dataset.faces = faces; pic.scrollLeft = 0 }
      pic.hidden = !cast.length
      // The right edge fades while there are more faces past it.
      pic.onscroll = () => pic.classList.toggle('more', pic.scrollWidth - pic.scrollLeft - pic.clientWidth > 2)
      pic.onscroll()
    }
    function wirePlayer() {
      $('#prgo').onclick = closeResume
      $('#prso').onclick = startOver
      // Skip intro: straight to where the title sequence ends, as a seek of the viewer's own (it is theirs from here).
      $('#pskip').onclick = () => {
        // "Watch intro" after an automatic skip: back to where it began, and left alone for the rest of this episode.
        if (autoSkipped) { const s = autoSkipped.span; autoSkipped = null; introWanted = true; $('#pskip').classList.remove('back'); clog('skip', {}, { what: 'watch-intro' }); setT(s.start); skipUp = null; syncSkip(); return }
        const i = skipUp
        if (!i || !v) return
        clog('skip', {}, { what: i.kind, from: Math.round(v.currentTime), to: Math.round(i.end), how: i.kind === 'recap' || info?.chapters?.some((c) => INTRO_RE.test(String(c.title).trim())) ? 'chapter' : 'print' })
        noteSkip(i.kind)
        setT(i.end)
        skipUp = { ...i, pressed: true } // passed by a press, not sat through (see introSat)
        syncSkip()
      }
      const bar = $('#pseek')
      // The picture above the bar is one tile of a sheet the server cut in the background once the download finished
      // (/api/stream/<t>/<f>/sprite); the geometry in its metadata is the same arithmetic as src/sprites.ts. Nothing is
      // generated while somebody scrubs -- cropping a still that is already on disk costs one image and no requests,
      // which is what the old per-second ffmpeg cut got wrong. No sheet (still downloading, or the cut not finished yet)
      // means the bar on its own, with no picture and nothing moving.
      const tip = $('#ptip'), tipShot = $('#ptipimg'), tipLab = $('#ptipt')
      let shot = null, shotFor = '', shotAsked = false, tipHide = 0
      // The sheet's tiles are 160 px wide; the preview is drawn bigger than that (up to 400 px, a fifth of a wide screen),
      // with the sheet scaled to match.
      const tipW = () => Math.round(Math.max(240, Math.min(400, innerWidth * 0.22, (bar.clientWidth || 300) - 8)))
      async function loadSheet(forWhat) {
        if (!play) return
        const m = await api(`/api/stream/${play.torrentId}/${play.fileIndex}/sprite/meta`).catch(() => null)
        // Not cut yet (the file finished a moment ago, and the sheet is made in the background): ask again in a minute
        // rather than never again for the rest of the episode.
        if (!m || !m.cols || !m.tileW) { setTimeout(() => { if (shotFor === forWhat && !shot) shotAsked = false }, 60_000); return }
        if (!alive || forWhat !== `${play.torrentId}:${play.fileIndex}`) return
        shot = m
        tipShot.style.backgroundImage = `url("/api/stream/${play.torrentId}/${play.fileIndex}/sprite")`
        tipShot.classList.add('has')
      }
      function hideTip() { clearTimeout(tipHide); tip.hidden = true }
      function showTip(t, hold) {
        const d = totalT()
        if (!d || !play) return
        // A new source is a new file, so a sheet belonging to the old one is dropped rather than shown over it.
        const forWhat = `${play.torrentId}:${play.fileIndex}`
        if (shotFor !== forWhat) {
          shotFor = forWhat; shot = null; shotAsked = false
          tipShot.classList.remove('has'); tipShot.style.backgroundImage = ''
        }
        if (!shot && !shotAsked) { shotAsked = true; void loadSheet(forWhat) }
        const pct = Math.max(0, Math.min(100, (t / d) * 100))
        // Kept inside the bar's own width, so the picture never hangs off the edge of a narrow screen.
        const w = bar.clientWidth || 1
        const half = Math.min(tipW() / 2 + 4, w / 2)
        tip.style.left = Math.max(half, Math.min(w - half, (pct / 100) * w)) + 'px'
        tip.hidden = false
        tipLab.textContent = fmtT(Math.max(0, t))
        clearTimeout(tipHide)
        if (hold) tipHide = setTimeout(hideTip, 1600)
        if (!shot) return
        const i = Math.max(0, Math.min(shot.count - 1, Math.floor(Math.max(0, t) / Math.max(0.5, shot.interval))))
        // The element is exactly one tile, so the sheet is laid out at its full size and shifted to the tile asked for.
        const k = tipW() / shot.tileW
        tipShot.style.width = tipW() + 'px'
        tipShot.style.backgroundSize = `${shot.cols * shot.tileW * k}px ${shot.rows * shot.tileH * k}px`
        tipShot.style.backgroundPosition = `${-((i % shot.cols) * shot.tileW * k)}px ${-(Math.floor(i / shot.cols) * shot.tileH * k)}px`
      }
      // Dragging paints the bar and the picture over it. A source that is all here (a finished file, or its single-file
      // copy) also moves the picture itself as the finger goes -- one seek at a time, the next only once the last has
      // landed, so a drag is never a hundred seeks in flight each interrupting the last. A playlist does not: every jump
      // there is a piece fetched (and, for a converted picture, made), so it gets the picture over the bar and one seek
      // where the finger lets go.
      let dragT = 0, liveAt = 0
      const liveSeek = (t) => {
        if (!v || v.seeking || Date.now() - liveAt < 120) return
        if (!(info?.mode === 'file' || (info?.mode === 'direct' && haveFrac >= 1))) return
        liveAt = Date.now()
        if (typeof v.fastSeek === 'function') v.fastSeek(t); else v.currentTime = t
      }
      const at = (e) => {
        const d = totalT() || 0, r = bar.getBoundingClientRect()
        return Math.min(Math.max(0, d - 0.4), ((e.clientX - r.left) / Math.max(1, r.width)) * d)
      }
      const paintDrag = () => {
        const d = totalT(); if (!d || !$('#pprog')) return
        const pct = Math.max(0, Math.min(100, (dragT / d) * 100))
        $('#pprog').style.width = pct + '%'; $('#pdot').style.left = pct + '%'
        $('#ptime').textContent = fmtT(dragT)
        bar.setAttribute('aria-valuenow', String(Math.round(pct)))
      }
      const onMove = (e) => { dragT = at(e); showTip(dragT); paintDrag(); if (bar.classList.contains('on')) liveSeek(dragT) }
      const endDrag = (commit) => {
        const was = bar.classList.contains('on')
        bar.classList.remove('on')
        if (was && commit) { setT(dragT); syncBar() }
        hideTip()
      }
      bar.addEventListener('pointerdown', (e) => {
        if (!v) return
        e.preventDefault(); bar.classList.add('on')
        try { bar.setPointerCapture(e.pointerId) } catch { /* older webview */ }
        onMove(e)
      })
      bar.addEventListener('pointermove', (e) => {
        if (bar.classList.contains('on')) return onMove(e)
        // Hovering with a mouse shows where a click would land, and its picture, as a scrubber on a desktop does.
        if (e.pointerType === 'mouse' && v) showTip(at(e))
      })
      bar.addEventListener('pointerleave', () => { if (!bar.classList.contains('on')) hideTip() })
      bar.addEventListener('pointerup', () => endDrag(true))
      bar.addEventListener('pointercancel', () => endDrag(false))
      // Skips gathered while the presses keep coming: the marker and the picture over the bar move at once, and the seek is
      // made 450 ms after the last press. A remote held on right walks the bar like a scrubber instead of firing a seek
      // (and, on a playlist, a fetch) for every repeat.
      let nudgeT = 0
      nudge = (d) => {
        if (!v) return
        const d0 = totalT() || 1e9
        pendingT = Math.max(0, Math.min(d0 - 0.4, (pendingT ?? nowT()) + d))
        dragT = pendingT
        paintDrag()
        showTip(pendingT, true)
        clearTimeout(nudgeT)
        nudgeT = setTimeout(() => { const t = pendingT; pendingT = null; if (t != null) setT(t); syncBar() }, 450)
      }
      bar.addEventListener('keydown', (e) => {
        if (!v || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
        e.preventDefault(); e.stopPropagation() // the window handler would move the same skip twice
        nudge(e.key === 'ArrowRight' ? 15 : -15)
        wake()
      })
      $('#ppp').onclick = () => { if (v) { if (v.paused) userPlay().catch(() => {}); else userPause() }; wake() }
      $('#pbw').onclick = () => { nudge(-10); wake() }
      $('#pfw').onclick = () => { nudge(10); wake() }
      $('#pfull').onclick = () => { if (carWide()) setCarMax(!carMax); else setFill(!fill); paint() }
      if (carWide()) $('#pfull').setAttribute('aria-label', 'Maximize')
      if (carPic) {
        $('#psyncm').onclick = () => { setCarSync(carSync - 50); wake() }
        $('#psyncp').onclick = () => { setCarSync(carSync + 50); wake() }
        setCarSync(carSync)
      }
      $('#pback').onclick = leavePlayer
      // A tap on the picture shows or hides the bar, as every other player does. While paused it only brings it back.
      // Hiding takes the focus off whatever was last tapped in the bar: a focused button keeps the bar on screen.
      $('#vw').addEventListener('click', () => { if (!v) return; if (v.paused) return wake(); if (pl.classList.contains('p-quiet') || menuOpen()) wake(); else { armQuiet(); hideBar() } })
      paint()
    }
    /** The certificate beside the title in the top bar -- and the same answer feeds the pause card: the show's
        overview and cast come back with the rating, so pausing needs no second call. The rating lives on the
        `series` object this endpoint returns, not on the envelope. */
    async function loadMeta() {
      const s = await api(`/api/series/${seriesId}`).catch(() => null)
      if (!s || !alive) return
      const el = $('#prate'), rate = s.series?.rating && s.series.rating !== 'Unrated' ? s.series.rating : ''
      if (el) { el.hidden = !rate; el.textContent = rate }
      meta = s
      fillPause()
      fillEpisodeButtons()
    }
    /**
     * Next episode, above the bar on the right: a white pill naming the one after. (There was a previous-episode pill beside
     * it; going back an episode is the show page's job, and the pill was one more thing in the remote's way.) Next is the
     * server's own choice (play.next, the same one Up next offers) when it has one, else the following playable episode in
     * the show's order. At the end of the show it greys out rather than going, so nothing moves between episodes. Moving on
     * keeps the place in this episode (it is not marked watched) and replaces it in the history, so Back still goes to the show.
     */
    function fillEpisodeButtons() {
      const box = $('#peps'); if (!box || !meta?.episodes?.length || !play) return
      const list = meta.episodes.filter((e) => e.available)
      const here = meta.episodes.findIndex((e) => e.label === play.title && (e.season ?? null) === (season === 'x' ? null : +season))
      const after = here >= 0 ? meta.episodes.slice(here + 1).find((e) => e.available) : null
      const next = play.next ? meta.episodes.find((e) => e.label === play.next.label && (e.season ?? null) === (play.next.season ?? null)) ?? { ...play.next, available: true } : after
      box.hidden = list.length < 2
      const name = (e) => `${epShort(e)}${e.title ? ' · ' + e.title : ''}`
      const nb = $('#pnext')
      nb.disabled = !next; $('b', nb).textContent = next ? name(next) : 'Last episode'
      nb.setAttribute('aria-label', next ? `Next episode: ${name(next)}` : 'No next episode')
      nb.onclick = async () => {
        if (!next) return
        closeWhy = 'next episode button'; clog('nav', {}, { via: 'next', to: next.label })
        await Promise.race([report(), new Promise((res) => setTimeout(res, 1200))])
        location.replace(`#/play/${seriesId}/${next.season ?? 'x'}/${encodeURIComponent(next.label)}`)
      }
    }
    addEventListener('keydown', key)
    // The app was in the background and has been brought back to the front. Android keeps the page exactly as it was, and
    // a source that stopped while it was away -- a TV link whose token ran out, a socket that dropped, the decoder released
    // with the surface -- stays stopped: nothing in here ever asked for it again, so the only way back was force-closing
    // the app. If the picture is in an error state, or has a source and no data at all, ask /info again and carry on from
    // where the viewer was. A fresh answer also carries a fresh link.
    const revive = () => {
      if (!alive || !v || !info) return
      if (!v.error && !(v.currentSrc && v.readyState === 0 && !v.paused)) return
      fileRetry = false
      noteRecover('revive', heldPos(), v.currentTime)
      loadInfo(info.audioIndex ?? 0, heldPos()).catch((e) => fail(e.message))
    }
    // Named, so leaving the player really removes it: the old arrow function could never be taken off again, and every
    // episode ever opened left one more listener behind.
    const onVisible = () => { if (document.hidden) { if (v && play && canReport()) report(); return lostFull() }; if (!document.fullscreenElement) { landscape = false; goLandscape() } revive() }
    addEventListener('visibilitychange', onVisible)
    /**
     * Let go of the picture for good. Taking a <video> off the page does NOT stop it: it keeps its decoder and its open
     * request to the server until the browser gets round to collecting it, and an Android WebView has only a handful of
     * each. A few episodes opened and left that way and the next one would not play at all -- its request queued behind
     * the dead ones, or no decoder left to give it -- until the app was force-closed, which is what freed them. Emptying
     * the source and calling load() releases both at once.
     */
    const releaseVideo = (el) => {
      if (!el) return
      ignoreError = true
      try { el.pause(); el.querySelectorAll('track').forEach((t) => t.remove()); el.removeAttribute('src'); el.load() } catch { /* already gone */ }
    }
    cleanup = () => {
      clog('close', {}, { why: closeWhy, watchedSec: startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0 })
      if (logPlayer?.pid === pid) logPlayer = null
      // Where the viewer stopped, written now rather than at the next ten-second tick that will never come. Left in the
      // credits, the episode is finished, and the show moves on to the next one.
      if (v && play && canReport()) report(creditAt != null && v.currentTime >= creditAt)
      alive = false; removeEventListener('visibilitychange', onVisible); document.removeEventListener('fullscreenchange', lostFull); if (play && info?.mode === 'hls') fetch(`/api/stream/${play.torrentId}/${play.fileIndex}/stop`, { method: 'POST', keepalive: true }).catch(() => {}); clearInterval(timer); clearTimeout(haveT); clearInterval(cdT); clearTimeout(subT); clearTimeout(idleT); clearInterval(quietT); clearTimeout(holdT); clearTimeout(stuckT); frameTr?.(true); idleArt?.stop(); hls?.destroy(); hls = null; releaseVideo(v); dropNative(); removeEventListener('keydown', key); document.removeEventListener('keydown', onQuietKey, true); top.hidden = !me; try { screen.orientation?.unlock?.() } catch { /* unsupported */ } if (document.fullscreenElement) document.exitFullscreen?.()
      carPic?.stop(); if (isCar) try { window.FlixCar?.immersive(false) } catch { /* an older app */ }
      if (window.__flixBack === onBack) window.__flixBack = pageBack
    }
    /** Android's Back button (see MainActivity): an open list closes first; otherwise Back leaves for the show's page. */
    const onBack = () => {
      const open = pl.querySelector('.p-menu .menu:not(.out)')
      if (open) { closePlayerMenu(open, open.parentElement.querySelector('button')); return true }
      leavePlayer()
      return true
    }
    window.__flixBack = onBack

    function fail(msg) {
      if (!alive) return
      // The screen a viewer sees, with everything the player knew: until now this left only the generic sentence behind.
      clog('fail', {}, { message: String(msg).slice(0, 300), said: friendly(msg, haveFrac >= 1).slice(0, 200), fileRetry, convertPic, tries, recoveries, coldTries, mediaError: v?.error?.code ?? null, mediaMessage: String(v?.error?.message ?? '').slice(0, 200), haveFrac: Math.round(haveFrac * 100) / 100 })
      api('/api/report', { torrentId: play?.torrentId, seriesId: +seriesId, label, kind: 'auto', message: msg }).catch(() => {})
      clearInterval(timer); clearTimeout(subT); hls?.destroy(); hls = null
      $('.mark')?.remove(); introOff(true); frameTr?.(true); $('#wait')?.classList.remove('first'); restoreWait(); clearInterval(tipT); if ($('#pwhile')) $('#pwhile').hidden = true; if ($('#psub')) $('#psub').hidden = true
      const said = friendly(msg, haveFrac >= 1)
      $('#msg').innerHTML = `<div style="max-width:34ch;line-height:1.5">${esc(said)}</div>${me?.is_admin && said !== msg && !/^Something went wrong playing this\.( Go back and try again\.)?$/i.test(msg) ? `<div class="dim" style="font-size:12px;margin-top:8px;color:rgba(255,255,255,.55)">${esc(msg)}</div>` : ''}
        <div style="display:flex;gap:10px;justify-content:center;margin-top:18px"><button class="btn primary" id="again">Try again</button><button class="btn" id="fback">Back</button></div>`
      $('#again').onclick = () => route()
      $('#fback').onclick = leavePlayer
      $('#again').focus({ preventScroll: true })
    }

    const sendReport = (kind, message) => api('/api/report', { torrentId: play?.torrentId, seriesId: +seriesId, label, kind, message }).catch(() => {})

    /** Drop a source that is not delivering and ask for the next-best one, without the viewer noticing more than a longer wait. */
    function switchSource(why = 'No data arrived, so another source was tried') {
      sendReport('auto', why)
      report()
      avoid.push(play.torrentId); tries++; started = false
      // The old source's intro hold must not fire on the new one: it took the wait screen down while the new file was still
      // being fetched, and left `holding` set for a picture that had never been held.
      clearTimeout(holdT); holding = false
      // A new copy has to play to show its first frame and take the wait screen down; a pause from the old one does not carry.
      userPaused = false
      clearInterval(timer); clearTimeout(subT); clearTimeout(haveT); haveT = null; clearTimeout(stuckT); hls?.destroy(); hls = null; if (v) { releaseVideo(v); v.remove(); v = null }
      // Nothing about the old file carries over to the new one. Its "on the box" share kept the bar (and the drag-to-seek
      // that a whole file allows) at the old file's level, the old poll kept running beside the new one's, and its credits
      // moment could bring up "Up next" in the middle of the new copy, which is cut differently.
      haveFrac = 0; stuckRetried = false; creditAt = null; creditDur = -1; creditFrom = null; creditChecked = 0; prefetched = false; skipNow = []; introWanted = false; autoSkipped = null; if (skipUp) { skipUp = null; const sb = $('#pskip'); if (sb) sb.hidden = true }
      // A new source is a new file, so the box goes and its countdown with it: leaving the interval running would send the
      // viewer to the next episode while the episode they are watching is still being fetched.
      clearInterval(cdT); upNextBox = null
      $('.p-next')?.remove()
      restoreWait(); $('#msg').textContent = 'Finding a faster source…'
      t0 = Date.now(); begin()
    }
    // One tap used to swap the copy at once, so a stray tap reloaded the episode with no word of why. It asks now, and says
    // what happened.
    $('#rep').onclick = async () => {
      const last = tries >= 3
      const ok = await askConfirm(last
        ? { title: 'Report a problem?', body: '<p>There is no other copy of this episode to try. Flix will tell the admin this one is not playing well.</p>', confirm: 'Report it' }
        : { title: 'Try a different copy?', body: '<p>Flix will switch to another copy of this episode, carry on from the same moment, and tell the admin this one had a problem.</p>', confirm: 'Try another copy' })
      wake()
      if (!ok || !alive) return
      if (last) { sendReport('manual', 'Reported with no other source left'); $('#rep').hidden = true; flashNote('Reported. Thanks for letting us know.'); return }
      sendReport('manual', 'Viewer tapped Something’s wrong'); flashNote('Trying another copy…'); switchSource('Viewer tapped Something’s wrong')
    }

    /**
     * The file is not on disk yet, so the screen would otherwise be black and silent. Say what is actually happening --
     * how much of THIS file, how fast, from how many people, and how long that leaves -- and keep waiting. After 20 s
     * with nothing playable it says so in plain words and offers a way out, rather than giving up on its own: a slow
     * 2021 season pack with two seeders is not a failure, it is a wait.
     */
    let msgNow = '', detOpen = false
    // A wait said the way a person says it: no seconds counted out, no bitrates, nothing that sounds like a torrent client.
    function niceLeft(ms) {
      const s = Math.round(ms / 1000)
      if (s < 50) return 'Almost ready'
      if (s < 95) return 'About a minute to go'
      const m = Math.round(s / 60)
      if (m < 55) return `About ${m} minutes to go`
      const h = Math.floor(m / 60), r = m % 60
      return r >= 5 ? `About ${h} hour${h > 1 ? 's' : ''} ${r} minutes to go` : `About ${h} hour${h > 1 ? 's' : ''} to go`
    }
    // The same numbers Settings shows, one tap away. They are the only way to tell a slow wait from a stuck one, so they are
    // never thrown away -- they are just not what plays on the television in the front room.
    $('#pmore').onclick = () => {
      detOpen = !detOpen
      $('#pmore').setAttribute('aria-expanded', String(detOpen))
      $('#pmore').textContent = detOpen ? 'Hide details' : 'Details'
      $('#pstats').hidden = !detOpen
    }
    /**
     * The facts under the trailer turn over every eleven seconds (showFacts).
     */
    let tipT = null
    /**
     * The show's own picture, shown twice from one download: sharp in the frame on the wait screen, and blurred behind
     * everything as the light that frame casts. The banner if there is one, else the poster; nothing if neither loads.
     * Asked for once, as soon as the screen is up, so it is usually there by the time the status line is.
     */
    function paintArt() {
      const frame = $('#pframe'), glow = $('#part')
      if (!frame || !glow || frame.firstChild) return
      const im = new Image(); im.alt = ''; im.decoding = 'async'
      im.onload = () => {
        const sharp = im.cloneNode(); sharp.className = 'in'
        frame.appendChild(sharp); glow.appendChild(im); glow.classList.add('in')
        requestAnimationFrame(() => sharp.classList.add('in'))
      }
      im.onerror = () => { if (!im.dataset.f) { im.dataset.f = 1; im.src = `/api/art/${seriesId}/poster` } }
      im.src = `/api/art/${seriesId}/banner`
    }
    /**
     * The first download's screen is three things: the show's trailer in the frame, a few facts about the show under it, and the
     * bar. The trailer comes in over the banner once it is really moving (its sound swelling in, as on Home), loops through the
     * show's checked trailers, and goes the moment the episode does. With trailers switched off in Profile, or none found, the
     * banner simply stays. The facts card is only shown when there are facts.
     */
    let wyw = false
    function startWhileYouWait() {
      if (wyw || !$('#pwhile') || !play) return
      wyw = true
      $('#wait').classList.add('first')
      api(`/api/series/${seriesId}/facts`).then((r) => { if (alive && !started && r?.facts?.length) showFacts(r) }).catch(() => {})
      if (previewsOn() && navigator.onLine) frameTrailer()
    }
    function frameTrailer() {
      const frame = $('#pframe'); if (!frame) return
      let dead = false, player = null, sound = null, settling = null, last = -1, box = null, ok = [], n = 0
      const fade = (on) => box?.classList.toggle('on', on)
      // now: a television takes it away at once, as it is about to start the episode's own decoder.
      frameTr = (now = false) => {
        if (dead) return
        dead = true; frameTr = null; settling?.(); settling = null; fade(false)
        const p = player, b = box; player = null
        const end = () => { sound?.cancel(); try { p?.destroy?.() } catch { /* already gone */ } b?.remove() }
        if (now || !sound) end(); else sound.down(TRAILER_SOUND_OUT_MS, end)
      }
      const play1 = () => { last = -1; settling?.(); settling = null; fade(false); try { player.loadVideoById({ videoId: ok[n % ok.length] }) } catch { /* gone */ } }
      ;(async () => {
        let ids; try { ids = await trailerIdsOf(seriesId) } catch { return }
        if (dead || !ids?.length) return
        try { await ytApi() } catch { return }
        if (dead || !frame.isConnected) return
        ok = [...ids]
        box = document.createElement('div'); box.className = 'pf-tr'; box.innerHTML = '<div id="pftp"></div>'
        frame.appendChild(box)
        player = new YT.Player('pftp', { videoId: ok[0], host: 'https://www.youtube-nocookie.com',
          playerVars: { ...ytIdentity(), autoplay: 1, mute: 1, controls: 0, disablekb: 1, fs: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3, cc_load_policy: 0 },
          events: {
            onReady: (e) => { if (dead) return; e.target.mute(); sound = trailerSound(e.target); try { e.target.getIframe?.()?.setAttribute('tabindex', '-1') } catch { /* fine */ } e.target.playVideo() },
            // Shown only once it has played for a moment, so YouTube's own play mark is never seen (see ytSettled).
            onStateChange: (e) => {
              if (dead) return
              last = e.data
              if (e.data === 2 && sound?.refused()) return
              if (e.data === 1 && !box.classList.contains('on')) settling ??= ytSettled(player, () => last, () => { settling = null; if (dead) return; fade(true); sound?.up() })
              else if (e.data === 0) { n++; play1() } // the next trailer, round and round until the episode is ready
            },
            // Private, removed or not embeddable: dropped, and the next one tried; with none left the banner stays.
            onError: () => { if (dead) return; ok.splice(n % ok.length, 1); if (ok.length) play1(); else frameTr?.(true) },
          } })
      })()
    }
    function showFacts(r) {
      const w = $('#pwhile'); if (!w) return
      const f = r.facts; let n = 0
      w.hidden = false
      w.classList.add('facts'); $('#phint').classList.add('src')
      const put = () => {
        const x = f[n % f.length]
        $('#pwt').textContent = `Did you know · ${x.tag}`
        $('#pwo').hidden = false; $('#pwo').textContent = x.text
        $('#phint').textContent = `${r.source?.name ?? 'Source'} · ${(n % f.length) + 1} of ${f.length}`; $('#phint').classList.add('in')
        n++
      }
      put()
      tipT = setInterval(() => {
        if (!alive || started) { clearInterval(tipT); return }
        w.classList.add('swap'); setTimeout(() => { put(); w.classList.remove('swap') }, 320)
      }, 11000)
    }
    function showWaiting(s, waited) {
      const frac = Math.max(0, Math.min(1, s.fileProgress ?? 0)), pct = Math.round(frac * 100)
      const left = s.dlspeed > 0 ? (1 - frac) * (s.size ?? 0) / s.dlspeed : 0
      // What the viewer reads: what is happening, then how long. A bar frozen at nothing reads as broken, so until bytes
      // arrive it drifts instead of sitting still.
      let head
      if (frac >= 1) head = 'Ready — opening it now'
      else if (pct >= 92) head = 'Almost there'
      else if (frac === 0 && waited > 20000) head = 'Still finding this one — fewer people are sharing it, so it is slower than usual'
      else if (frac === 0 && waited > 6000) head = 'Looking for a source'
      else head = play?.firstTime ? 'Downloading this episode for the first time' : 'Getting your episode ready'
      if (head !== msgNow) { $('#msg').textContent = head; msgNow = head }
      // Not all of it on the box after all (the list said it was, but the file is still arriving): it is being fetched, so
      // the download screen takes over from the opening.
      if (frac < 0.999) introOff()
      // Said once, in plain words, under the headline: why this takes a moment, and that it only happens the first time.
      const sub = play?.firstTime && frac < 1 ? 'Nobody has watched this one yet, so Flix is fetching it for you. It is kept on the server, so next time it starts right away.' : ''
      if ($('#psub').textContent !== sub) { $('#psub').textContent = sub; $('#psub').hidden = !sub }
      if (play?.firstTime && frac < 1) startWhileYouWait()
      $('#pnow').hidden = false
      $('#pbar').classList.toggle('wait', frac <= 0)
      $('#pfill').style.width = pct + '%'
      $('#peta').textContent = frac >= 1 ? '' : left > 0 ? niceLeft(left * 1000) : frac > 0 ? 'Just a moment' : ''
      $('#pmore').hidden = frac >= 1
      const stats = [`${pct}%`]
      if (s.dlspeed > 0) stats.push(mbps(s.dlspeed))
      stats.push(s.seeds > 0 ? `${s.seeds} ${s.seeds === 1 ? 'person' : 'people'} sharing it` : 'nobody sharing it right now')
      $('#pstats').textContent = stats.join(' · ')
      $('#pstats').hidden = !detOpen
      $('#cnc').hidden = waited < 20000
    }
    // Leaving while it downloads is allowed and is not a fault: the download carries on and the episode is here next time.
    $('#cnc').onclick = () => { clearInterval(timer); leavePlayer() }

    async function begin() {
      paintArt()
      try {
        const askedAt = Date.now()
        play = await api('/api/watch', { seriesId: +seriesId, season: season === 'x' ? null : +season, label, avoid, play: true })
        clog('watch', {}, { ms: Date.now() - askedAt, position: Math.round(Number(play.position) || 0), playQuality: play.quality ?? null, next: play.next?.label ?? null, avoid })
        if (!alive) return
        if (play.firstTime) introOff()
        // A different episode: the position kept for the last one says nothing about this one.
        held = 0
        // What the server holds for this file, read fresh as the episode is opened: the resume condition that outranks
        // whatever startAt the caller passed (see resumeTarget in attach).
        savedPos = Number(play.position) > 5 ? Number(play.position) : 0
        startOverAsked = false
        if (savedPos > 30) offerResume(savedPos)
        $('#pt').textContent = play.seriesName || label; $('#pe').textContent = label + (play.episodeTitle ? ' · ' + play.episodeTitle : '')
        if ($('#ptb')) { $('#ptb').textContent = play.seriesName || ''; $('#pts').textContent = label + (play.episodeTitle ? ' · ' + play.episodeTitle : '') }
        $('#rep').hidden = false
        fillEpisodeButtons()
        const qc = $('#q'); qc.textContent = play.quality; qc.hidden = false
        const base = `/api/stream/${play.torrentId}/${play.fileIndex}`
        // The wait screen's numbers, once a second until the picture starts -- and then no more: this used to keep asking
        // every second for the whole episode, a request (and a call into qBittorrent) a second spent on a screen nobody
        // could see any more.
        timer = setInterval(async () => {
          if (started) { clearInterval(timer); return }
          const s = await api(base + '/status').catch(() => null)
          if (!alive || !s || s.error || started) return
          showWaiting(s, Date.now() - t0)
        }, 1000)
        await loadInfo(0, play.position)
      } catch (e) {
        // No room for this episode: offer to make some ("running low" when it was the next episode starting on its own), then try again.
        if (e.space && !play && alive) { if (await spaceModal({ need: e.need, auto: autoRun > 0 }) && alive) return begin() }
        fail(e.message)
      }
    }

    /**
     * The next episode can't be fetched ahead of time for want of space: stop the show and ask, once per episode. Yes gets it
     * now (past the pre-download pause, never past the hard floor); either way the episode carries on where it was.
     */
    let askedRoom = false
    async function noRoomNext(where, need) {
      if (askedRoom || !alive || document.querySelector('.pin-modal')) return
      askedRoom = true
      const wasPlaying = !v.paused
      try { v.pause() } catch { /* fine */ }
      clog('noroom', {}, { need, next: true })
      const yes = await spaceModal({ need, auto: true, interrupt: true })
      if (!alive) return
      if (yes) await api('/api/space/next', where).then((r) => { if (r?.ok) flashNote('The next episode is on its way') }).catch((e) => flashNote(e.message))
      if (wasPlaying && alive) v.play()?.catch?.(() => {})
    }

    async function loadInfo(a, startAt) {
      // Answers can come back out of order: a step-down, then a second one before the first had landed, and the older
      // answer -- the size just left -- replaced the newer one. That is a picture flapping 1080 <-> 720 for one episode
      // (2026-11-04, four quality recoveries on torrent 2273108), so only the last ask is allowed to fill `info` in.
      const seq = ++infoSeq
      const base = `/api/stream/${play.torrentId}/${play.fileIndex}`
      const q = [a ? 'a=' + a : '', qAsk() ? 'q=' + qAsk() : '', convertPic ? 'x=1' : '', 'cv=' + [...CAN_PLAY, ...nativeAudio()].join(',')].filter(Boolean).join('&')
      const infoAskedAt = Date.now()
      const got = await api(`${base}/info${q ? '?' + q : ''}`)
      if (seq !== infoSeq || !alive) return
      info = got
      skipNow = skipSpans(info) // where the skip button belongs in this file (a new source can differ)
      clog('info', {}, { ms: Date.now() - infoAskedAt, asked: q.replace(/cv=[^&]*/, '').slice(0, 60), seekable: !!got.seekable, converting: !!got.converting, qualities: got.qualities ?? [], subs: (got.subs ?? []).length, audioTracks: (got.audio ?? []).length })
      // The audio language chosen on this device wins over the file's default track, and with no choice made yet that is
      // English: an anime release's first track is usually Japanese, with the English dub second. Subtitles stay on either way.
      if (!a) {
        const i = pickAudio(info.audio, store.get('audio', null) || 'eng')
        if (i > 0) return loadInfo(i, startAt)
      }
      if (!alive) return
      attach(startAt)
      wireSubs(); wireSubMenu(); wireNudge(); wireAudio(); wireQuality()
    }

    /** Which rendition /info has just handed the player: a copied picture, a converted one, a smaller one, or a file. */
    const sourceFamily = () => {
      if (!info) return null
      const u = String(info.url ?? '')
      if (info.mode === 'direct') return 'raw'
      if (info.mode === 'file') return 'file'
      if (/\/hls-q\//.test(u)) return 'encode-small'
      if (/\/hls-x\//.test(u)) return 'encode'
      if (/\/hls-a\//.test(u)) return 'copy-audio'
      return 'copy'
    }
    /** The sound the source carries, so a change of track across a swap sits in the log beside the drift. */
    const sourceAudio = () => {
      const a = info?.audio?.[info?.audioIndex ?? 0]
      return a ? `${a.lang || 'und'}${a.channels ? 'x' + a.channels : ''}` : null
    }
    /**
     * Picture against sound, measured rather than guessed. The element's clock is driven by the audio renderer, and
     * requestVideoFrameCallback reports the media time of the frame actually on screen, so the gap between the two IS the
     * A/V skew at that moment. Every source carries a fixed render latency in that gap, so what is kept is the skew
     * relative to the first ten seconds of THIS source: that difference is the drift, and past 150 ms a person hears it.
     * Once a second, one line only when it is over, never more than one per ten seconds -- this must cost the picture
     * nothing, which is also why there is no Web Audio tap: routing the sound through an AudioContext to measure it
     * would change the very pipeline being measured, and break a television.
     */
    let driftT = null, frameMt = null, rvfcOn = false, skewBase = [], driftOver = 0, driftSentAt = 0, resyncAt = 0
    const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1] }
    function startDrift() {
      clearInterval(driftT)
      skewBase = []; driftOver = 0; driftSentAt = 0; frameMt = null
      if (v && !rvfcOn && v.requestVideoFrameCallback) {
        rvfcOn = true
        const tick = (_now, md) => { frameMt = md.mediaTime; v.requestVideoFrameCallback(tick) }
        v.requestVideoFrameCallback(tick)
      }
      driftT = setInterval(sampleDrift, 1000)
    }
    function sampleDrift() {
      // A hidden page draws no frames while the sound plays on (a phone's screen off, the app behind another): the gap
      // there is the browser resting the picture, not drift, and it filled the log with "drift" that nobody could see.
      if (document.hidden) { driftOver = 0; return }
      if (!alive || !v || frameMt == null || v.paused || v.seeking || v.readyState < 2 || !(v.currentTime > 1)) return
      const skew = v.currentTime - frameMt
      // The source's own latency, taken once: before it is known there is nothing to compare against.
      if (skewBase.length < 10) { skewBase.push(skew); return }
      const driftMs = Math.round((skew - median(skewBase)) * 1000)
      if (Math.abs(driftMs) <= 150) { driftOver = 0; return }
      ++driftOver
      // Measured and never mended: 340 "drift" lines in the box's log, every one of them left as it was. Picture and sound
      // that stay a quarter of a second or more apart for three seconds running are put back together by asking the element
      // for the moment it is already at -- a seek realigns the decoders -- at most once a minute, and the source's latency is
      // taken again afterwards, because a seek can change it.
      if (Math.abs(driftMs) >= 250 && driftOver >= 3 && Date.now() - resyncAt > 60_000) {
        resyncAt = Date.now(); driftOver = 0
        const at = v.currentTime
        api('/api/diag/client', { kind: 'resync', at: Math.round(at * 10) / 10, driftMs, family: sourceFamily(), audio: sourceAudio(), torrentId: play?.torrentId ?? null, fileIndex: play?.fileIndex ?? null }).catch(() => {})
        try { v.currentTime = at; guardSeek(at, true) } catch { /* not seekable right now */ }
        skewBase = []
        return
      }
      if (driftOver < 2 || Date.now() - driftSentAt < 10_000) return
      driftSentAt = Date.now()
      api('/api/diag/client', { kind: 'drift', at: Math.round(v.currentTime * 10) / 10, driftMs, height: v.videoHeight || null,
        readyState: v.readyState, paused: !!v.paused, family: sourceFamily(), audio: sourceAudio(),
        torrentId: play?.torrentId ?? null, fileIndex: play?.fileIndex ?? null }).catch(() => {})
    }
    function attach(startAt) {
            selfAt = Date.now()
      /**
       * A source is never swapped UNDER a running pipeline. Destroying the playlist and setting the next one left the
       * element's own audio output carrying the clock of the source that had gone, and picture and sound then ran at
       * different speeds for the rest of the episode -- the one thing a stop and a restart fixes, because a restart tears
       * the whole pipeline down (reported 2026-11-04: "the sound does not match up to the video"). So an attach that
       * replaces a source goes through exactly the teardown a fresh open starts from: paused, playlist destroyed, src
       * removed, load() run. What it lands back on is heldPos(), never the clock load() has just zeroed.
       */
      const replacing = !!(hls || (v && (v.getAttribute('src') || v.currentSrc || v.srcObject)))
      hls?.destroy(); hls = null
      if (replacing) releaseVideo(v)
      // The native player for a file the box marked `native` (its sound only the device's own player decodes), the page's
      // <video> for everything else. The same element moves between the two when a retry changes which one this file needs.
      const wantNative = !!(info.native && nativeOk())
      if (v && !!v.__native !== wantNative) { if (v.__native) v.__unnative(); else makeNative(v) }
      /**
       * Where this source has to land, in precedence order, decided in one place and asked the same way by everything
       * in the player that needs a position. The order is not the order the arguments arrive in, and that is the point:
       *
       *   1. the live clock, once the picture has moved off its first frame. Nothing in here drags playback backwards;
       *   2. the freshest position the server is known to hold for THIS file. An episode that has been played before
       *      resumes where it was left, whatever startAt a caller captured before that was known -- a retry that says
       *      0:00 because no frame has played yet, or a stale capture from an earlier open, must not reopen at the start;
       *   3. the caller's startAt, while the server holds nothing for this file;
       *   4. zero.
       *
       * The saved point is only ever adopted while the resume is still owed (clock at ~0: a fresh attach, the first
       * frame, a recovery whose swap zeroed the clock). Behind the live clock it is ignored, not applied.
       */
      const resumeTarget = () => {
        const at = resumePoint({ clock: v && v.currentTime, held, saved: savedPos, asked: startOverAsked ? 0 : startAt })
        return at > 1 ? at : 0
      }
      if (!v) {
        $('#vw').innerHTML = '<video autoplay playsinline poster="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="></video>'
        v = $('video')
        // The TV app's own player, for a file the box sent as it is because this device said it takes the sound (see
        // nativevideo.js). The element stays the one everything below listens to; only what feeds it changes.
        if (wantNative) makeNative(v)
        v.autoplay = !userPaused
        if (fill || carMax) v.style.objectFit = 'cover'
        carPic?.mount($('#vw'))
        // Flix has no volume of its own: the phone's buttons and the television's remote are the volume. Full and unmuted
        // always, which also undoes a level an older version saved on this device (a muted episode reads as broken).
        v.volume = 1; v.muted = false
        // The first frame. Some TV WebViews never fire 'playing' for an episode that is plainly under way (sound and all),
        // which left the logo and "Ready — opening it now" over the show for good -- so the clock moving counts too.
        const firstFrame = () => {
          if (started) return
          started = true
          startedAt = Date.now()
          clog('firstframe', {}, { ms: startedAt - openedAt })
          clearTimeout(stuckT)
          // The picture waits on its first frame behind the logo; the show starts at the moment the logo begins to fade (4 seconds after opening).
          const left = INTRO_MS - (Date.now() - introAt)
          const reveal = () => { holding = false; revealWait(); $('#cnc').hidden = true; if (!userPaused) v.play().catch(() => {}); wake() }
          if (left > 0) { holding = true; v.pause(); holdT = setTimeout(reveal, left) } else reveal()
        }
        v.addEventListener('playing', firstFrame, { once: true })
        // A play that gets going clears the one-retry latch, so a later failure on the same episode is not swallowed: the
        // retry above was only ever allowed once, for the life of the element.
        v.addEventListener('playing', () => { fileRetry = false; if (started && !holding) revealWait(true) })
        watchQuality(v)
        for (const ev of ['timeupdate', 'progress', 'durationchange', 'loadedmetadata', 'canplay']) v.addEventListener(ev, syncBar)
        for (const ev of ['play', 'playing', 'pause', 'ended', 'emptied', 'volumechange', 'waiting']) v.addEventListener(ev, paint)
        // The dimmed "paused" frame must never outlive a picture that is moving: a source swap, a hold that ended or a browser that
        // skips 'play' can leave the class on while the video runs, so the clock is also checked against it.
        v.addEventListener('timeupdate', () => { if (pl.classList.contains('paused') && !v.paused && !holding) paint() })
        // A seek into a part of the file that has not arrived yet leaves the picture frozen with nothing to say why. The ring
        // is shown while the element is waiting for data (and not before the first frame, where the loading mark is up).
        const spin = (on) => { const el = $('#pspin'); if (el) el.hidden = !(on && started) }
        for (const ev of ['waiting', 'seeking']) v.addEventListener(ev, () => spin(v.readyState < 3))
        for (const ev of ['playing', 'seeked', 'canplay', 'pause', 'emptied']) v.addEventListener(ev, () => spin(false))
        // ...and a clock that is moving takes it away whatever the element says. A TV's WebView playing at the edge of what
        // has arrived can stay at HAVE_CURRENT_DATA (2) and never fire 'playing' or 'canplay' after a stall or a seek, so
        // the ring sat over a show that had long since carried on.
        let spinT = -1
        v.addEventListener('timeupdate', () => { if (!v.paused && !v.seeking && spinT >= 0 && v.currentTime > spinT) spin(false); spinT = v.currentTime })
        const haveStatus = async () => {
          const st = await api(`/api/stream/${play.torrentId}/${play.fileIndex}/status`).catch(() => null)
          if (!alive || !st || st.error) return
          haveFrac = Math.max(haveFrac, Math.min(1, Number(st.fileProgress) || 0))
          // Whether the box is still cutting this file's pieces, and how far it has got: what tells a cold start from a box
          // that has stopped, when the player has run out of its own patience (see coldGrace in attach).
          buildNow = st.hls && st.hls.made < st.hls.of ? { made: st.hls.made, of: st.hls.of, running: !!st.hls.running, at: Date.now() } : null
          syncBar()
          // Nothing left to ask: the file is all here and no piece of it is still being made.
          if (haveFrac >= 1 && !buildNow) { clearTimeout(haveT); haveT = null }
        }
        // The wait screen's numbers are worth 4 seconds until the picture starts; an episode being cut as it plays is worth a
        // look every 20 while it lasts, and the loop ends the moment there is nothing left to learn.
        const haveLoop = async () => {
          await haveStatus()
          if (alive && haveT) haveT = setTimeout(() => void haveLoop(), started ? 20_000 : 4000)
        }
        haveT = setTimeout(() => void haveLoop(), 0)
        // What the player itself felt: a stall, a seek, a picture that dropped to a lower resolution. The server only sees its
        // side of a gap, and the two timestamps together say which end was slow.
        watchStalls(v, () => play)
        // The picture coming back must always take the artwork with it: paint() runs on play and pause and wakes while
        // paused, but a play event that finds no pause in between (a resume after a stall, a source swap) would
        // otherwise leave the artwork sitting over a show that is playing again.
        // Paused or started by anything but the viewer, once the episode is under way: a reload, a stall the browser gave up
        // on, a TV's own remote, autoplay after a source swap ("it resumes on its own after I pause" is this line).
        // Only what nobody asked for is written: a pause while the viewer had it playing (not a reload this player started, not
        // the intro hold), and a play while the viewer had paused it.
        v.addEventListener('pause', () => { if (alive && started && !holding && !userPaused && !v.ended && !v.seeking && Date.now() - selfAt > 1500 && Date.now() - userActAt > 800) clog('autopause') })
        v.addEventListener('play', () => { if (alive && started && userPaused && Date.now() - userActAt > 800) clog('autoplay', {}, { whilePausedByViewer: true }) })
        v.addEventListener('play', () => { if (!holding) { userPaused = false; v.autoplay = true }; artRun++; idleArt?.hide(); pl.classList.remove('idle'); armQuiet() })
        let lastT = -1
        v.ontimeupdate = () => {
          // Playing for real: not paused, a picture to show, and the clock has moved on since the last tick.
          const moving = !v.paused && v.readyState >= 2 && lastT >= 0 && v.currentTime > lastT
          lastT = v.currentTime
          // The first seek has landed: the element's own clock now says where the show is, so nothing may hand the old
          // resume point to a stream that opens again.
          if (resumeOwed && v.currentTime >= resumeOwed - 5) resumeOwed = 0
          if (v.currentTime > 1 && v.currentTime > held) held = v.currentTime
          if (moving) firstFrame()
          // The logo comes down when the first frame is revealed, but that happens once per element. If anything put it
          // back up since (a hand-over from the TV, a source swap) and the picture is now plainly playing, take it down.
          if (started && !holding && isPlaying(v)) revealWait(true)
          if (Date.now() - lastSave > 10000) { lastSave = Date.now(); report() }
          // Is this the credits? Reading a chapter list once a second is enough -- timeupdate fires four times a second on a
          // desktop and the moment is a whole minute wide, so this is answered on a throttle rather than on every tick.
          const now = Date.now()
          syncSkip()
          syncResume()
          if (now - creditChecked > 1000) {
            creditChecked = now
            const m = creditMoment(info, v)
            // Again whenever the answer could have changed: a runtime that has only just become known, one that moved, or a
            // better source (a measured marker arriving where the estimate stood in). Otherwise it is kept.
            if (m.at != null && (creditAt == null || Math.abs(m.dur - creditDur) > 1 || CREDIT_RANK[m.from] > CREDIT_RANK[creditFrom])) {
              // A few seconds of grace: a measured black card or a chapter boundary lands on the last frame of the scene, and the
              // box arriving right then read as too early. Never pushed to within ten seconds of the end.
              creditAt = m.dur > 0 ? Math.min(m.at + 5, Math.max(m.at, m.dur - 10)) : m.at; creditDur = m.dur; creditFrom = m.from
            }
            if (creditAt != null && v.currentTime >= creditAt) showUpNext()
            // Went back into the episode from the credits (to see the last scene again): the countdown would have cut it
            // off and opened the next one 15 seconds later. The box goes, and comes back when the credits do.
            else if (upNextBox && creditAt != null && v.currentTime < creditAt - 5) upNextCancel?.()
          }
          const dur = knownDuration(info, v)
          if (!prefetched && dur && v.currentTime / dur >= 0.6) {
            prefetched = true // watched past 60%: line up the next episode, so "Up next" is instant
            const where = { seriesId: +seriesId, season: season === 'x' ? null : +season, label, torrentId: play.torrentId, fileIndex: play.fileIndex }
            api('/api/prefetch', where).then((r) => { if (r?.noRoom && alive) noRoomNext(where, r.noRoom.need) }).catch(() => {})
          }
        }
        v.onpause = report
        v.onended = onEnded
        // Attached once, for the whole player, and it must be able to fire more than once. Nothing else listens for an
        // error on the <video>, so any play the server refuses or the device drops (a 409 while the repack is still being
        // written, a 404, a 5xx, a TV link whose token ran out, a socket that went nowhere) gets one more ask of /info --
        // by then the repack has finished or been given up on, and the ask carries a fresh link -- and plays that instead.
        // With { once: true } a second failure called nothing at all and left a black screen with the loading mark turning
        // over for ever. A play that gets going clears the latch again, so a later failure retries too. The error the
        // unload below causes on purpose is skipped; attach() clears that again as soon as a source is set.
        // The TV's own player reopened the file where it was, after the television took its decoder back (nativevideo.js):
        // not an error, but a recovery the log should show.
        v.addEventListener('nativerestart', (e) => { if (alive) noteRecover('native ' + (e.detail?.why || 'restart'), e.detail?.at || 0, e.detail?.at || 0) })
        v.addEventListener('error', () => {
          if (!alive) return
          if (ignoreError) { ignoreError = false; return }
          if (!v.currentSrc && !v.getAttribute('src') && !v.srcObject) return // no source at all is not playback going wrong
          // MEDIA_ERR_DECODE: this device cannot decode these bytes (PIPELINE_ERROR_DECODE in the log, twice three seconds
          // apart and then a dead episode, because the retry below asked for the very same file). Once, ask the box to
          // convert the picture instead; that plays on anything.
          const fam = sourceFamily()
          if (v.error?.code === 3 && !convertPic && fam !== 'encode' && fam !== 'encode-small') {
            convertPic = true
            $('#msg').textContent = 'Converting this episode for this device…'
            const land = resumeTarget()
            noteRecover('decode', land, v.currentTime)
            v.removeAttribute('src')
            ignoreError = true
            try { v.load() } catch { /* nothing to unload */ }
            loadInfo(info.audioIndex ?? 0, land).catch((e) => fail(e.message))
            return
          }
          if (!fileRetry) {
            fileRetry = true
            $('#msg').textContent = 'Trying that again…'
            // Read before the element is emptied: load() puts its clock back to zero. With nothing played yet this is
            // the saved position, not 0:00 -- asking for 0:00 here dropped the resume point and then wrote it back.
            const land = resumeTarget()
            noteRecover('error', land, v.currentTime)
            v.removeAttribute('src')
            ignoreError = true
            try { v.load() } catch { /* nothing to unload */ }
            loadInfo(info.audioIndex ?? 0, land).catch((e) => fail(e.message))
            return
          }
          fail('Something went wrong playing this. Go back and try again.')
        })
      }
      const viaHls = info.mode === 'hls' && window.Hls?.isSupported()
      // HDR: the source's HEVC stream copied through untouched looks better than any downconvert to 8-bit, but only
      // a device that decodes HEVC main10 in MP4 can show it. Ask the browser, and fall back to the 1080p HLS cut.
      let canHdr = !!(info.hdrUrl && !info.useHdrOff && window.MediaSource && ['hvc1.2.4.L153.B0', 'hvc1.1.6.L153.B0', 'hev1.1.6.L153.B0', 'hvc1.1.6.L150.B0']
        .some((c) => MediaSource.isTypeSupported(`video/mp4; codecs="${c}"`)))
      info.useHdr = canHdr
      const src = canHdr ? info.hdrUrl : info.url
      // A single-file ("file") play is the page's own origin, so a TV's WebView already carries the session cookie the
      // signed path stands in for: it gets the same URL as everyone else.
      const url = viaHls || info.mode === 'file' ? src : 'remote' in v ? (canHdr ? info.hdrTvUrl : info.tvUrl) : src
      ignoreError = false // a source is about to be set: from here on an error is a real one
      resumeAt = resumeTarget()
      // Which source this is, and whether one had to be torn down to be here: a swap mid-episode is never invisible
      // again, and neither is the drift it may have caused. Both fire per attach, so they are a handful of lines an hour.
      api('/api/diag/client', { kind: 'attach', at: Math.round(resumeAt * 10) / 10, family: sourceFamily(), audio: sourceAudio(),
        height: info.quality || null, destroyed: replacing, readyState: v?.readyState ?? null,
        torrentId: play?.torrentId ?? null, fileIndex: play?.fileIndex ?? null }).catch(() => {})
      startDrift()
      resumeOwed = resumeAt
      /**
       * Where this source has to be: the resume point while the first seek is still owed, then the element's own clock,
       * and -- when a swap has just taken that clock to zero -- the last position it showed.
       */
      const wantAt = () => resumeOwed || (v && v.currentTime > 1 ? Math.max(v.currentTime, held) : heldPos())
      /**
       * Where this source is being opened, decided once for the whole attach. Declared HERE, outside the branch that plays a
       * playlist, because the guard below (a rebuilt source that came back behind where it aimed is put forward again) reads
       * it too: it was `const openAt` inside the playlist branch and read outside it, and that is a ReferenceError -- not a
       * wrong position -- so EVERY attach that aimed past five seconds threw "openAt is not defined": every quality change,
       * every recovery, every retry after a stall. That is what "stop the video and start it again to get it to work" was,
       * from 0.3.89 until here: the in-place repair could never run, and only a fresh open ever worked.
       */
      const openAt = wantAt()
      if (viaHls) {
        // startPosition: open straight at the resume point instead of loading the first piece and jumping -- but only while
        // that point is still owed. It does not expire inside hls.js: StreamController.onMediaAttached calls
        // startLoad(config.startPosition) after every attachMedia(), and recoverMediaError() is detachMedia() + attachMedia()
        // with the element's clock already taken back to zero, so the position it restored was the stale resume point -- an
        // episode half an hour in went back to the minute it had been opened at. The first attach is the only one that gets
        // it; swapMedia() below hands any re-attach the live clock.
        // No CEA-608 captions from inside the picture: they arrived as a second, unlabelled captions track of their own,
        // which is how the CC list ended up with two entries ticked at once.
        // fragLoadPolicy: the box answers a segment only once it has been cut, and waits up to two minutes for one (see
        // vodSegment). hls.js gave up on the first byte after ten seconds -- "fragLoadTimeOut, Timeout after 10000ms | seg 0"
        // in the log, an episode dead before it started on a box busy cutting the one before -- so it waits 45 now, and a
        // retry after a timeout carries on rather than starting the wait over with the same short fuse.
        hls = new Hls({ maxBufferLength: 90, backBufferLength: 60, startFragPrefetch: true, enableCEA708Captions: false, renderTextTracksNatively: true,
          fragLoadPolicy: { default: { maxTimeToFirstByteMs: 45_000, maxLoadTimeMs: 120_000, timeoutRetry: { maxNumRetry: 3, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 6, retryDelayMs: 1000, maxRetryDelayMs: 8000 } } },
          ...(openAt > 5 ? { startPosition: openAt } : {}) })
        hls.loadSource(url); hls.attachMedia(v)
        let mediaFixes = 0
        // An undefined start is hls.js's own "no position given"; anything above five seconds is a place to open at.
        const liveOrNothing = () => (wantAt() > 5 ? wantAt() : undefined)
        // hls.js recovers a decoder error by dropping the media and attaching it again, and it reads config.startPosition
        // when it does. Told the live clock first, the re-attach comes back to where the viewer is; told nothing, it would
        // go back to whatever resume point this instance was created with.
        const swapMedia = () => { hls.config.startPosition = wantAt() || -1; hls.recoverMediaError() }
        hls.on(Hls.Events.ERROR, (_, d) => {
          if (!d.fatal) return
          // Every fatal error is written down before anything is done about it. The second one used to reach the viewer as the
          // generic sentence with NOTHING in the log -- 2026-11-05 13:44:46 played three seconds after a recovery and died with
          // only that sentence to show for it, so the next occurrence could not be explained.
          noteHlsProblem(d)
          // A dropped request or a decoder hiccup is not the end of the episode: hls.js can pick up from both, which is
          // what it is asked to do (twice) before anything is said to the viewer.
          if (d.type === Hls.ErrorTypes.NETWORK_ERROR && mediaFixes < 2) { mediaFixes++; hls.startLoad(liveOrNothing()); return }
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR && mediaFixes < 2) { mediaFixes++; swapMedia(); return }
          // The box was still cutting this file's pieces a moment ago. A cold start feeds the player as it goes and hls.js runs
          // out of patience long before ffmpeg is done, so the retry budget is spent on a build that was going to arrive.
          if (coldGrace(d.type === Hls.ErrorTypes.MEDIA_ERROR ? swapMedia : () => hls.startLoad(liveOrNothing()))) return
          // A copied picture this device keeps failing to decode: once, the converted one instead of the error screen.
          const fam = sourceFamily()
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !convertPic && fam !== 'encode' && fam !== 'encode-small') {
            convertPic = true
            const land = resumeTarget()
            noteRecover('decode', land, v?.currentTime ?? 0)
            hls?.destroy(); hls = null
            loadInfo(info.audioIndex ?? 0, land).catch((e) => fail(e.message))
            return
          }
          hls?.destroy(); hls = null
          // An HDR copy the device cannot decode (or a source that turned out not to be HDR) drops back to the 1080p cut rather than failing.
          if (canHdr) { info.useHdrOff = true; canHdr = false; attach(resumeTarget()) } else fail('Something went wrong playing this. Go back and try again.')
        })
      } else v.src = url
      // Open at the resume point. Some TV WebViews ignore a jump made before the picture can play, so it is tried again as the
      // picture becomes playable, until it has taken (or the viewer has moved it themselves, or a few tries have gone by).
      if (resumeAt > 5) {
        const el = v
        let tries = 0
        const jump = () => {
          if (!alive || v !== el || userSeeked || tries >= 6) return stop()
          const at = wantAt() // the resume point only until it has been reached; after that, where the picture already is
          if (!at || Math.abs(el.currentTime - at) < 5) return stop()
          tries++
          try { el.currentTime = at } catch { /* not seekable yet */ }
        }
        const evs = ['loadedmetadata', 'canplay', 'playing']
        const stop = () => evs.forEach((ev) => el.removeEventListener(ev, jump))
        evs.forEach((ev) => el.addEventListener(ev, jump))
        if (!viaHls) jump() // an hls.js playlist opens at startPosition itself; the listeners above only catch a miss
        /**
         * Nothing may leave the picture behind where this play already was. A swap takes the element's clock to zero, and
         * hls.js can open a fresh playlist at the start however it was told to start; either used to put an episode back
         * at 0:00 under the viewer. For the first twenty seconds of a rebuilt source, a clock more than three seconds
         * behind where the rebuild was aimed is put back -- unless the viewer has moved it themselves -- and the log keeps
         * the fact that it happened, which is what was missing on 2026-11-04.
         */
        if (openAt > 5) {
          const el = v
          const from = openAt
          const endsAt = Date.now() + 20_000
          let tries = 0
          const noRewind = () => {
            if (!alive || v !== el || userSeeked) return
            if (Date.now() > endsAt || tries >= 3) return el.removeEventListener('timeupdate', noRewind)
            if (el.readyState >= 2 && el.currentTime < from - 3) {
              const back = el.currentTime
              tries++
              try { el.currentTime = from } catch { /* not seekable yet */ }
              if (tries === 1) noteRecover('rewound', from, back)
            }
          }
          el.addEventListener('timeupdate', noRewind)
        }
      }
      // A reload under a show the viewer paused stays paused: it lands on the same frame and waits for them.
      if (!userPaused) v.play?.().catch(() => {})
      // A finished file that has not started playing half a minute after it was handed over is stuck, not slow: nothing
      // is being waited for. Ask /info once more (a fresh link, and the box's fresh view of the file) and play that.
      //
      // Unless something IS being waited for: the box says an ffmpeg is cutting this file's pieces right now (a cold
      // playlist on a slow drive). Starting again then threw the wait away and began it once more -- the "plays a few
      // seconds, freezes, restarts after 30 s" of 2026-11-18. So a box still working gets up to two more half-minutes
      // (the server gives up on a piece at two minutes anyway), and only a box that has stopped is asked again.
      clearTimeout(stuckT)
      let stuckWaits = 0
      const stuckCheck = () => {
        if (!alive || started || stuckRetried || !v || haveFrac < 1) return
        const b = buildNow
        if (b && b.running && Date.now() - b.at < 12_000 && stuckWaits < 2) {
          stuckWaits++
          clog('stuckwait', {}, { made: b.made, of: b.of, waits: stuckWaits })
          stuckT = setTimeout(stuckCheck, 30_000)
          return
        }
        stuckRetried = true
        hls?.destroy(); hls = null
        releaseVideo(v)
        loadInfo(info.audioIndex ?? 0, wantAt() || resumeTarget()).catch((e) => fail(e.message))
      }
      stuckT = setTimeout(stuckCheck, 30_000)
    }

    /**
     * Where the viewer is, written to the server. Not before the picture has reached the place it was resumed from: the
     * first tick of a resumed episode reports 0:00 -- the element is still at the start while the jump to the resume
     * point is under way -- and that 0:00 overwrote the real place, so the next open began from the start or the show
     * looked like it was on another episode altogether.
     */
    let resumeAt = 0
    // The resume point this source has not reached yet, and 0 from the moment the first seek has actually landed. It is
    // what attach() hands hls.js as startPosition, and the only thing that may do so: see the note there.
    let resumeOwed = 0
    /**
     * The furthest this play has been, kept out of reach of the element, and never moved backwards by a recovery.
     *
     * A source that has to be built again -- a media error, a swap, a quality change, the app coming back to the front --
     * takes the element's clock to zero for a moment, sometimes before the code rebuilding it can read that clock at all.
     * Reading the clock back at that point returned 0, the new source opened at the start, and the episode played from
     * the beginning again (measured 2026-11-04: a stall at 0:28, then the same file from 0:00). Every path that puts the
     * picture back asks heldPos() instead of the clock, so no rebuild can be behind where the viewer already was.
     * Reset only when a different episode is opened.
     */
    let held = 0
    const heldPos = () => {
      const at = resumePoint({ clock: v && v.currentTime, held, saved: savedPos })
      return at > 1 ? at : 0
    }
    /**
     * A fatal error from hls.js, in the log with hls.js's own words.
     *
     * The FIRST such error already reached the log through noteRecover('error'). The second did not: the player went straight
     * to fail(), which posts the generic sentence to /api/report and nothing else, so 2026-11-05 13:44:46 showed the viewer
     * "Something went wrong playing this" two seconds after a recovery with no record anywhere of what actually failed --
     * type, details, error code, readyState, clock. This is that record.
     */
    const noteHlsProblem = (d) => {
      const err = d?.error ?? {}
      api('/api/diag/client', {
        kind: 'error', at: Math.round((v?.currentTime || 0) * 10) / 10, height: v?.videoHeight || null,
        readyState: v?.readyState ?? null, paused: !!v?.paused, attempts: recoveries,
        // why and code are cut short by the server: the type and details are what name the failure, the code is what the box
        // said, and the message carries the URL's tail (which segment, which playlist) and hls.js's own sentence.
        why: String(d?.details ?? d?.type ?? 'unknown'), code: `${d?.type ?? ''}${err.code ? '/' + err.code : ''}`,
        message: [err.message, d?.frag ? `seg ${d.frag.sn ?? '?'}` : '', d?.url ? String(d.url).split('/').slice(-2).join('/') : ''].filter(Boolean).join(' | '),
        torrentId: play?.torrentId ?? null, fileIndex: play?.fileIndex ?? null,
      }).catch(() => {})
    }
    /**
     * One more go for error that arrived while the box was still cutting the episode.
     *
     * A cold play is handed its pieces as ffmpeg makes them, and hls.js spends its patience on a build that was going to
     * arrive anyway: on 2026-11-05 13:44:46 the pieces were still coming (made 51 of 173) when the player gave up three
     * seconds into the picture. The claim is CHECKED against the server, never assumed: with nothing being made for this file,
     * or a report staler than twelve seconds, the answer is no and the Try again screen comes up as before. Bounded twice over
     * -- four extra goes, and never more than ninety seconds of them -- so a box whose encoder has died still ends there.
     */
    let coldTries = 0, coldFrom = 0
    const coldGrace = (resume) => {
      if (coldTries >= 4) return false
      const t = Date.now()
      if (!coldFrom) coldFrom = t
      if (t - coldFrom > 90_000) return false
      const b = buildNow
      if (!b || !b.of || b.made >= b.of || t - b.at > 12_000) return false
      coldTries++
      noteRecover('cold', heldPos(), v?.currentTime || 0)
      try { resume() } catch { return false }
      return true
    }
    /** A rebuild that put the picture back somewhere else, recorded: restarts used to leave no trace in the log at all. */
    let recoveries = 0
    const noteRecover = (why, at, from) => {
      recoveries++
      api('/api/diag/client', { kind: 'recover', at: Math.round(at * 10) / 10, from: Math.round((from || 0) * 10) / 10, why: String(why).slice(0, 40),
        height: v?.videoHeight || null, readyState: v?.readyState ?? null, paused: !!v?.paused, attempts: recoveries,
        torrentId: play?.torrentId ?? null, fileIndex: play?.fileIndex ?? null }).catch(() => {})
    }
    // The freshest position the server is known to hold for this file: what /api/watch answered when the episode was
    // opened, and then every place written back since. It outranks a startAt captured earlier, because a show that has
    // been played before resumes where it was left (see resumeTarget in attach).
    let savedPos = 0
    let startedAt = 0
    const canReport = () => started && !!v && (userSeeked || !resumeAt || Math.abs(v.currentTime - resumeAt) < 30 || v.currentTime > resumeAt || Date.now() - startedAt > 120_000)
    function report(ended) {
      if (!v || !play) return
      if (!isFinite(v.duration) && !info?.duration) return
      if (ended !== true && !canReport()) return
      const position = ended === true ? (Number(info?.duration) || v.currentTime) : v.currentTime
      // The server is being told where this file is: that is now the freshest point it holds, and a later attach must
      // resume from here rather than from a startAt captured before this write.
      if (position > 5) savedPos = position
      return saveProgress({ torrentId: play.torrentId, fileIndex: play.fileIndex, position, duration: info?.duration || v.duration, ended: ended === true },
        { seriesId: String(seriesId), season: season === 'x' ? null : +season, label: play.title })
    }

    /* ---------- up next ----------
       The next episode is offered while the credits are still running, not after the file has stopped, so the handover is
       like a streaming service's rather than a wait on a black screen. One function draws the box for every trigger: the
       credits check on timeupdate, the video's own `ended`. */

    /** When the credits begin, in seconds, or null while nothing at all is known about the runtime.
        Three answers, in order of trust: a chapter named for the credits is exact; then the moment Flix measured with
        ffmpeg when the file finished downloading; with neither, the closing stretch of the episode. The whole of it is
        kept to its own arguments, and between the two markers below, so a test can lift this code out of the file and run
        the real thing (test/credits.test.ts) rather than a copy of it. */
    /* credits-begin */
    // A chapter named for the end of the episode. Whoever made the file names it "Credits", "End Credits" or "Outro"; the
    // extra words cover the closing ones the most common muxers write, and nothing here matches "Closing Time", a chapter
    // title a file may carry for other reasons, because the whole word has to be there.
    const CREDITS_RE = /\b(credits|end credits|outro|closing|closing credits)\b/i
    /** The runtime to work from: what the server probed, else what the player itself knows. 0 while neither does. */
    function knownDuration(info, el) {
      const d = info?.duration || el?.duration || 0
      return Number.isFinite(d) && d > 0 ? d : 0
    }
    /** Where the credits begin, and which of the three answers it came from. `at` is null only while nothing is known at
        all: no runtime and no chapter list. That is the case this used to give up in -- a probe that reported no duration
        over HLS, with no chapters, left no moment to wait for, so only the end of the file ever brought the box up. */
    function creditMoment(info, el) {
      const dur = knownDuration(info, el)
      const chapters = info?.chapters
      if (!dur && !chapters?.length) return { at: null, dur: 0, from: null }
      const ch = chapters?.find((c) => CREDITS_RE.test(c.title) && c.start > 0 && (!dur || c.start < dur - 5))
      if (ch) return { at: ch.start, dur, from: 'chapter' }
      // From the server: 'introdb' when people marked it on TheIntroDB; otherwise measured on the box, 'print' when it is
      // where this episode's closing theme begins (the sound it shares with the others of its season), else 'marker' -- a
      // black card with silence in the closing minutes.
      const m = info?.creditsAt
      const src = info?.creditsFrom === 'introdb' ? 'introdb' : info?.creditsFrom === 'print' ? 'print' : 'marker'
      if (m > 0 && (!dur || m < dur - 3)) return { at: m, dur, from: src }
      // With nothing measured yet, the closing 3.5% of the runtime, held between 25 seconds and a minute: a half-hour
      // sitcom gets its last 46 seconds, an hour-long drama its last minute. The old 8% (45 s to 2.5 min) put the box up
      // over the last scene of most episodes; arriving a little after the credits begin is the lesser mistake.
      return { at: dur > 0 ? Math.max(0, dur - Math.min(60, Math.max(25, dur * 0.035))) : null, dur, from: 'estimate' }
    }
    /* credits-end */

    /* intro-begin */
    // A chapter named for the title sequence. "OP" is how anime releases name their opening.
    const INTRO_RE = /^(intro|opening|opening credits|opening titles|title sequence|titles|op)$/i
    /** Where this episode's intro is, or null: a chapter named for it, else info.intro -- TheIntroDB's answer, or failing
        that what the box found the episode shares with others of its season at its start. Too short to be worth a button, or reaching past half the
        episode, it is not one. */
    function introSpan(info) {
      const ch = info?.chapters?.find((c) => INTRO_RE.test(String(c.title).trim()) && c.end > c.start)
      const s = ch ? { start: ch.start, end: ch.end } : info?.intro
      const dur = Number(info?.duration) || 0
      if (!s || !(s.end - s.start >= 8) || (dur && s.end > dur / 2)) return null
      return { start: Math.max(0, s.start), end: s.end }
    }
    // "Previously on" is different in every episode, so nothing the episodes share can find it: only a chapter named for
    // it, or TheIntroDB (info.recap).
    const RECAP_RE = /^(recap|previously|previously on\b.*|last time\b.*)$/i
    /** Where this episode's recap is, from a chapter named for it, else TheIntroDB, or null. */
    function recapSpan(info) {
      const ch = info?.chapters?.find((c) => RECAP_RE.test(String(c.title).trim()) && c.end > c.start) ?? info?.recap
      const dur = Number(info?.duration) || 0
      if (!ch || !(ch.end - ch.start >= 8) || (dur && ch.end > dur / 2)) return null
      return { start: Math.max(0, ch.start), end: ch.end }
    }
    /** What the skip button can skip in this file, in order: the recap, then the intro. */
    const skipSpans = (info) => [['recap', recapSpan(info)], ['intro', introSpan(info)]].filter(([, s]) => s).map(([kind, s]) => ({ kind, ...s }))
    /** Whether the button is up at `t`: from a span's first second until three seconds before it ends, where skipping it
        would save nothing. */
    const skipShows = (span, t) => !!span && t >= span.start && t < span.end - 3
    /* intro-end */
    /* ---------- resume, or start over ----------
       An episode opened partway through says so, with a way back to its start: "Resuming from 23:14", Resume and Start
       over, over the loading screen and for eight seconds of the picture, then gone by itself. It never waits on an
       answer -- the episode resumes either way. On a television Resume has the remote, so an OK pressed out of habit
       changes nothing. */
    let startOverAsked = false, resumeSince = 0
    function offerResume(at) {
      const box = $('#presume')
      if (!box) return
      $('#prt').textContent = `Resuming from ${fmtT(at)}`
      box.hidden = false; box.classList.remove('out'); resumeSince = 0
      if (isTv) $('#prgo').focus({ preventScroll: true })
    }
    function closeResume() {
      const box = $('#presume')
      if (!box || box.hidden || box.classList.contains('out')) return
      const had = box.contains(document.activeElement)
      box.classList.add('out')
      setTimeout(() => { box.hidden = true }, 320)
      if (had) (pl.tabIndex >= 0 ? pl : document.body).focus?.({ preventScroll: true })
    }
    /** Eight seconds after the picture is up, the offer goes by itself. */
    function syncResume() {
      if ($('#presume')?.hidden || !started || holding) return
      if (!resumeSince) resumeSince = Date.now()
      else if (Date.now() - resumeSince > 8000) closeResume()
    }
    function startOver() {
      clog('startover', {}, { from: Math.round(savedPos || held || v?.currentTime || 0) })
      startOverAsked = true; savedPos = 0; held = 0; resumeOwed = 0
      if (v && (v.currentSrc || v.getAttribute('src'))) setT(0)
      closeResume()
    }
    /* ---------- always skip the intro (per show, on this device) ----------
       Pressing Skip intro in two different episodes of a show in a row offers to do it from now on. Said yes to, the intro
       is skipped as it starts, and the button stays a few seconds as "Watch intro" for the time it is wanted after all.
       "Not now" is remembered too, so the question is asked once per show. The list lives on the Profile page. */
    const autoSkip = () => store.get('autoskip', {}) // { [seriesId]: 1 always skip, 0 declined }
    let askedHere = false, introWanted = false, autoSkipped = null
    function noteSkip(kind) {
      if (kind !== 'intro') return
      const runs = store.get('skipruns', {}), r = runs[seriesId] ?? { n: 0, last: null }
      if (r.last === label) return // the same episode twice is one press
      r.n += 1; r.last = label; runs[seriesId] = r; store.set('skipruns', runs)
      if (r.n >= 2 && autoSkip()[seriesId] == null && !askedHere) askAutoSkip()
    }
    /** An intro played through without a press: the run of skips is broken. */
    function introSat() { const runs = store.get('skipruns', {}); if (runs[seriesId]) { delete runs[seriesId]; store.set('skipruns', runs) } }
    function askAutoSkip() {
      const box = $('#pask'); if (!box) return
      askedHere = true
      $('#pakt').textContent = `Always skip the intro of ${play?.seriesName || 'this show'}?`
      box.hidden = false; box.classList.remove('out')
      if (isTv) $('#paky').focus({ preventScroll: true })
      const done = (answer) => {
        clearTimeout(box._t)
        if (answer != null) { const a = autoSkip(); a[seriesId] = answer; store.set('autoskip', a); clog('autoskip', {}, { on: !!answer }) }
        const had = box.contains(document.activeElement)
        box.classList.add('out'); setTimeout(() => { box.hidden = true }, 320)
        if (had) (pl.tabIndex >= 0 ? pl : document.body).focus?.({ preventScroll: true })
      }
      $('#paky').onclick = () => done(1)
      $('#pakn').onclick = () => done(0)
      box._t = setTimeout(() => done(null), 12_000) // unanswered: asked again another day, never assumed
    }
    let skipNow = [], skipUp = null
    /** Put the Skip intro button up or away for where the picture is now. On a television it takes the remote's focus as
        it appears (one press of OK skips, as on a streaming service) unless the viewer is already on the control bar, and
        hands it back to the picture as it goes. */
    function syncSkip() {
      const b = $('#pskip')
      if (!b) return
      const t = v?.currentTime ?? 0
      const span = v && started && !holding ? skipNow.find((s) => skipShows(s, t)) ?? null : null
      // Skipped by itself (see autoSkip): the button stays six seconds as "Watch intro", then goes like any other.
      if (autoSkipped) {
        if (Date.now() - autoSkipped.at < 6000 && !span) { if (b.hidden) { b.firstChild.textContent = 'Watch intro '; b.classList.add('back'); b.hidden = false; b.classList.remove('out') } return }
        autoSkipped = null; b.classList.remove('back')
        if (!span) { b.classList.add('out'); setTimeout(() => { if (!skipUp && !autoSkipped) b.hidden = true }, 300); skipUp = null; return }
      }
      if (span?.kind === 'intro' && !introWanted && autoSkip()[seriesId] === 1 && span !== skipUp) {
        clog('skip', {}, { what: 'intro', from: Math.round(t), to: Math.round(span.end), how: 'always' })
        autoSkipped = { at: Date.now(), span }
        setT(span.end)
        return
      }
      // The intro ran past its end with nobody pressing Skip: the run of skips for "always skip" starts again.
      if (!span && skipUp?.kind === 'intro' && !skipUp.pressed && t >= skipUp.end - 3.5 && t < skipUp.end + 10) introSat()
      if (span === skipUp) return
      const was = skipUp
      skipUp = span
      if (span) {
        b.firstChild.textContent = span.kind === 'recap' ? 'Skip recap ' : 'Skip intro '
        if (was) return // straight from the recap into the intro: same button, new words, focus kept
        b.hidden = false; b.classList.remove('out')
        const a = document.activeElement
        if (isTv && (!a || a === document.body || a === pl || !a.closest?.('#pctl, .p-menu, .p-next, #peps, #top'))) b.focus({ preventScroll: true })
      } else {
        const had = document.activeElement === b
        b.classList.add('out')
        setTimeout(() => { if (!skipUp) b.hidden = true }, 300)
        if (had) (pl.tabIndex >= 0 ? pl : document.body).focus?.({ preventScroll: true })
      }
    }

    // Where that moment is for this file, which answer it came from, and the runtime it was worked out against. Worked out
    // again whenever the answer could have changed -- a runtime that has only just become known, one that moved, or a
    // measured marker arriving where the estimate stood in for it -- and never on every tick: once a second at most.
    const CREDIT_RANK = { estimate: 0, marker: 1, print: 2, introdb: 3, chapter: 4 }
    /** Answers sure enough that the countdown runs with the credits, as a streaming service's does: a chapter named for them,
        or the closing theme itself. The others only offer the next episode until the file is about to end. */
    const CREDITS_SURE = new Set(['chapter', 'print'])
    let creditAt = null, creditDur = -1, creditFrom = null, creditChecked = 0
    // One showing per play. Not now sets `upNextMuted` for the rest of the episode: neither the credits check nor the end
    // of the file brings the box back, and navigating away does not need to because the whole view goes with it.
    let upNextMuted = false, upNextBox = null, upNextCancel = null

    function showUpNext() {
      // Nothing to offer, already offered, or already declined: no box. A countdown that is already running is left alone
      // rather than restarted, so the `ended` path does not give the viewer a second helping of the same 15 seconds.
      if (!alive || upNextMuted || upNextBox || !play?.next) return
      // The countdown is fifteen seconds and the next episode's bytes start right here: the server starts the fetch, the
      // probe and the first piece now, so pressing "Play now" (or letting it run) lands on a warm episode instead of the
      // twelve seconds a cold one spends waiting for its first bytes. Fire and forget: this box must never wait on it.
      api('/api/warm', { seriesId: +seriesId, season: season === 'x' ? null : +season, label }).catch(() => {})
      const nx = play.next, target = `#/play/${seriesId}/${nx.season ?? 'x'}/${encodeURIComponent(nx.label)}`
      // The episode as the show page knows it (meta, loaded with the player): its still and the first lines of what it is
      // about, so the card says what comes next rather than only its number. Without them it is the plain card as before.
      const known = meta?.episodes?.find((e) => e.label === nx.label && (e.season ?? null) === (nx.season ?? null))
      const still = known?.still, about = known?.overview
      const box = document.createElement('div'); box.className = 'p-next' + (still ? ' has-still' : '')
      box.innerHTML = `${still ? `<div class="p-next-still"><img alt="" src="${esc(still)}" onload="this.classList.add('in')" onerror="this.closest('.p-next').classList.remove('has-still');this.parentElement.remove()"></div>` : ''}<small>Up next</small><b>${esc(nx.label)}${nx.title ? ' · ' + esc(nx.title) : ''}</b>${about ? `<p class="p-next-o">${esc(about)}</p>` : ''}<div class="actions"><button class="btn primary" id="nn">${I.play} Play now</button><button class="btn" id="nc">Not now</button></div><div class="cd"><i id="cdb"></i></div>`
      pl.appendChild(box)
      upNextBox = box
      // The box comes up when the credits are thought to begin, but the countdown does not start until the file itself is
      // about to run out. Where the credits begin is a guess (a measured black card, a chapter, or a share of the runtime),
      // and a guess that is early cut off the last scene; reality shows also carry on under their credits, and a drama's
      // credits often roll over a picture that is still playing. So during the credits the box only offers: Play now moves
      // on at once, Not now puts it away, and otherwise the episode plays out. The fifteen seconds start when there are
      // fifteen seconds of file left (fewer if the file has already ended), so the move lands as the file ends.
      // The bar starts empty and fills over the countdown, so it reads as time running out rather than time left.
      // Where the credits are known for certain, the countdown starts with the box: sitting through two minutes of names
      // before the next episode came up read as "late". Otherwise it waits for the end of the file, as below.
      const sure = CREDITS_SURE.has(creditFrom)
      const bar = $('#cdb'), LEFT = 15
      clearInterval(cdT)
      let left = LEFT, counting = false
      bar.style.transition = 'none'; bar.style.transform = 'scaleX(0)'
      // On to the next one: this episode is finished (the credits are all that is left), so it is written as watched before
      // the next one opens -- otherwise the show stayed "on" this episode at 97% and Resume brought the viewer back to its
      // credits. The move replaces this episode in the history, so Back goes to the show, not into the episode before.
      let moving = false
      const onward = async () => {
        if (moving) return
        // The countdown ran out on its own: one more episode nobody asked for. Past ten in a row, ask first.
        if (left <= 0) {
          if (autoRun >= Number(store.get('stillAfter', STILL_WATCHING_AFTER))) { stillWatching(); return } // stillAfter: a test's way in
          autoRun++
        }
        moving = true
        closeWhy = left <= 0 ? 'up next countdown' : 'up next play now'; clog('nav', {}, { via: left <= 0 ? 'countdown' : 'upnext', to: nx.label })
        clearInterval(cdT)
        await Promise.race([report(true), new Promise((r) => setTimeout(r, 1500))])
        location.replace(target)
      }
      const fileLeft = () => {
        if (!v || v.ended) return 0
        const d = knownDuration(info, v)
        return d > 0 ? Math.max(0, d - v.currentTime) : Infinity
      }
      const startCount = () => {
        counting = true
        left = Math.max(5, Math.min(LEFT, Math.ceil(fileLeft())))
        box.classList.add('counting')
        bar.style.transition = 'none'; bar.style.transform = `scaleX(${(LEFT - left) / LEFT})`
        requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.transition = `transform ${left}s linear`; bar.style.transform = 'scaleX(1)' }))
      }
      // Paused, the countdown waits too: pausing in the credits to answer the door used to come back to the next episode
      // already playing. The bar stops where it is and runs on for the seconds left when play resumes. The end of the file
      // (paused and ended) and a TV that has the show count as running.
      let frozen = false
      const tick = () => {
        if (!counting) {
          if (sure || fileLeft() <= LEFT) startCount()
          return
        }
        if (v && v.paused && !v.ended) {
          if (!frozen) { frozen = true; bar.style.transition = 'none'; bar.style.transform = `scaleX(${(LEFT - left) / LEFT})` }
          return
        }
        if (frozen) { frozen = false; requestAnimationFrame(() => { bar.style.transition = `transform ${left}s linear`; bar.style.transform = 'scaleX(1)' }) }
        if (--left <= 0) onward()
      }
      cdT = setInterval(tick, 1000)
      if (sure || fileLeft() <= LEFT) startCount()
      const cancel = () => { clearInterval(cdT); if (upNextBox === box) { upNextBox = null; upNextCancel = null } box.classList.add('out'); setTimeout(() => box.remove(), 350) }
      upNextCancel = cancel
      const dismiss = () => { upNextMuted = true; cancel() }
      $('#nn').onclick = onward
      $('#nc').onclick = dismiss
      /** Ten episodes have started themselves: the box makes way for the question, and nothing more opens until it is
          answered. Continue carries on (and pressing it starts the count again); Stop goes back to the show. */
      function stillWatching() {
        clearInterval(cdT)
        clog('stillwatching', {}, { after: autoRun })
        upNextMuted = true // the credits check must not bring the box (and its countdown) straight back
        cancel()
        const q = $('#pstill'); if (!q) return
        $('#pstt').textContent = `Still watching ${play?.seriesName || ''}?`.replace(' ?', '?')
        q.hidden = false; q.classList.remove('out')
        if (isTv || !document.activeElement || document.activeElement === document.body || document.activeElement === pl) $('#pstg').focus({ preventScroll: true })
        $('#pstg').onclick = () => { autoRun = 0; q.classList.add('out'); setTimeout(() => { q.hidden = true }, 320); clog('nav', {}, { via: 'stillwatching', to: nx.label }); moving = true; report(true); location.replace(target) }
        $('#pstn').onclick = () => { q.hidden = true; closeWhy = 'still watching: stop'; leavePlayer() }
      }
      // A remote needs something to land on, so on a television Play now takes the focus. A computer keeps what it was
      // doing: taking the focus off the seek bar, a field being typed into or a button already pressed would drop it.
      const a = document.activeElement
      if (isTv || !a || a === document.body || a === pl) $('#nn').focus({ preventScroll: true })
    }

    function onEnded() {
      closeWhy = 'finished'; clog('ended', {}, { next: play?.next?.label ?? null })
      report(true)
      if (!play.next) return leavePlayer()
      showUpNext()
    }

    /* captions: ONE subtitle, the English one the server picked (see /info), and CC switches it on or off. Every other text
       track -- one hls.js or the browser adds on its own -- is kept switched off whenever anything changes. */
    let subPick = null // the subtitle's `n` while CC is on, or null for off
    const trackEls = () => [...v.querySelectorAll('track[data-n]')]
    const engSub = () => info?.subs?.[0]
    function applySubs() {
      if (!v) return
      for (const t of v.textTracks) {
        const el = trackEls().find((x) => x.track === t)
        const want = el && subPick != null && el.dataset.n === String(subPick) ? 'showing' : 'disabled'
        if (t.mode !== want) t.mode = want
      }
      const btn = $('#pcc')
      if (btn) { btn.hidden = !engSub(); btn.classList.toggle('on', subPick != null); btn.setAttribute('aria-pressed', String(subPick != null)) }
      // The nudge needs somewhere to put its number: a subtitle with no key (a file beside the video before it has arrived) is
      // not offered the control at all, rather than offering buttons that cannot remember anything.
      for (const id of ['#psubm', '#psubp']) { const b = $(id); if (b) b.hidden = !engSub()?.sync || !engSub() }
    }
    function setSubs(n) {
      subPick = n
      store.set('cc', n != null)
      applySubs()
    }
    function wireSubs() {
      v.querySelectorAll('track').forEach((t) => t.remove())
      clearTimeout(subT)
      const eng = engSub()
      // On unless the viewer has turned CC off on this device. A new key: the old one could hold an "off" left over from
      // the subtitle list, which kept CC off with nobody having asked for that.
      subPick = eng && store.get('cc', true) ? eng.n : null
      // Whatever this subtitle was last nudged by is on the episode already (see /info), so the readout is right on the first
      // frame rather than after a round trip, and a nudge made in another window is not lost by opening this one.
      subOff = eng?.offset || 0
      paintOff()
      if (eng) { mountTrack(eng); watchSync(eng) }
      // Whatever adds a track of its own, or turns one on, is put back to the one choice. Idempotent, so it cannot loop.
      v.textTracks.onaddtrack = applySubs
      v.textTracks.onchange = applySubs
      applySubs()
      // The file is still arriving, so a subtitle read from it only covers what has downloaded: read it again as it grows,
      // soon while it has nothing in it yet, then every minute and a half. One from the web is whole from the start.
      if (!eng || eng.n === 'o') return
      const again = async () => {
        if (!alive) return
        const st = await api(`/api/stream/${play.torrentId}/${play.fileIndex}/status`).catch(() => null)
        if (!alive) return
        if (subPick != null) { mountTrack(eng); applySubs() }
        if (st && st.fileProgress >= 1) return watchSync(eng)
        subT = setTimeout(again, trackEls()[0]?.track?.cues?.length ? 90000 : 30000)
      }
      subT = setTimeout(again, 30000)
    }
    /* The server measures a subtitle against the sound in the background and says so with x-flix-sync: "pending" until the
       answer is kept. Ask again every 15 s (twenty times at most) and load the track once more when it turns "done", so the
       corrected timing arrives without anybody touching anything. "wait" means the video is not whole yet; the loop above
       calls this again when it is. */
    async function watchSync(s, tries = 0) {
      clearTimeout(syncT)
      if (!alive || tries > 20) return
      const r = await fetch(s.url + '?r=' + Date.now(), { cache: 'no-store' }).catch(() => null)
      if (!alive || !r) return
      const st = r.headers.get('x-flix-sync')
      if (st === 'done' && tries > 0) { if (subPick != null) { mountTrack(s); applySubs() } return }
      if (st === 'pending') syncT = setTimeout(() => watchSync(s, tries + 1), 15000)
    }
    function mountTrack(s) {
      v.querySelector(`track[data-n="${s.n}"]`)?.remove()
      const t = document.createElement('track')
      t.kind = 'subtitles'; t.label = s.label; t.dataset.n = s.n; t.src = s.url + '?r=' + Date.now()
      if (s.lang && s.lang !== 'und') t.srclang = s.lang.length === 2 ? s.lang : ''
      v.appendChild(t)
      liftCues(t)
      t.track.mode = 'disabled' // applySubs turns on the one that is chosen
    }

    /* audio language: more than one track means a small menu; picking one restarts the picture at the same spot */
    function wireAudio() {
      const btn = $('#aud')
      btn.hidden = info.audio.length < 2
      btn.onclick = (e) => {
        e.stopPropagation()
        const mine = btn.parentElement.querySelector('.menu:not(.out)')
        closeLists() // any other list goes first: only one is ever open over the picture
        if (mine) return
        const m = document.createElement('div'); m.className = 'menu'
        m.innerHTML = `<div class="who">Audio</div>${info.audio.map((t) => `<button data-n="${t.n}" ${t.n === info.audioIndex ? 'aria-current="true"' : ''}>${t.n === info.audioIndex ? '✓ ' : ''}${esc(t.label || 'Track ' + (t.n + 1))}</button>`).join('')}`
        btn.parentElement.appendChild(m) // its own container, not the first `.p-menu` on the page
        m.querySelectorAll('button[data-n]').forEach((b) => b.onclick = async () => {
          const n = +b.dataset.n; closePlayerMenu(m, btn)
          if (n === info.audioIndex) return
          store.set('audio', info.audio[n].lang)
          const at = heldPos()
          try { await loadInfo(n, at) } catch (err) { fail(err.message) }
        })
      }
    }

    /* picture size: Auto, the original, or a smaller converted cut for a slow connection. Picking one carries on at the same spot. */
    function wireQuality() {
      const btn = $('#pq')
      const sizes = info.qualities || []
      btn.hidden = !sizes.length
      btn.textContent = info.quality ? info.quality + 'p' : qSetting() === 'auto' ? 'AUTO' : 'HD'
      btn.onclick = (e) => {
        e.stopPropagation()
        const mine = btn.parentElement.querySelector('.menu:not(.out)')
        closeLists() // any other list goes first: only one is ever open over the picture
        if (mine) return
        const pick = qSetting()
        const row = (val, label) => {
          const on = String(pick) === String(val)
          return `<button role="menuitemradio" aria-checked="${on}" data-q="${val}"${on ? ' aria-current="true"' : ''}>${on ? '\u2713 ' : ''}${esc(label)}</button>`
        }
        const m = document.createElement('div'); m.className = 'menu'; m.setAttribute('role', 'menu')
        m.innerHTML = `<div class="who">Quality</div>` + row('auto', 'Auto' + (pick === 'auto' && info.quality ? ` (${info.quality}p now)` : '')) + row('orig', 'Original') +
          sizes.map((h) => row(h, `${h}p \u00b7 slow connection`)).join('')
        btn.parentElement.appendChild(m)
        m.querySelectorAll('button[data-q]').forEach((b) => b.onclick = async (ev) => {
          ev.stopPropagation(); closePlayerMenu(m, btn)
          const val = b.dataset.q === 'auto' || b.dataset.q === 'orig' ? b.dataset.q : Number(b.dataset.q)
          if (val === 'auto') autoQuality = 0 // a fresh start: the original first, stepping down again only if it stalls
          store.set('quality', val)
          if (qAsk() === (info.quality || 0)) { btn.textContent = info.quality ? info.quality + 'p' : val === 'auto' ? 'AUTO' : 'HD'; return }
          switchQuality()
        })
      }
    }
    /** Load the size qAsk() names at the spot the viewer is at. Stalls right after the switch are the new stream starting. */
    let qQuietUntil = 0
    // A switch has been asked for and has not landed yet. Without it, the three short waits that come with a cold play could
    // ask for the same step down again while the first was still on its way, and the second answer is what put the size back.
    let qSwitching = false
    async function switchQuality() {
      qQuietUntil = Date.now() + 15_000
      qSwitching = true
      // Never the clock alone: a step-down happens because the picture stalled, and a stalled element can read 0 while the
      // show is half an hour in. The held position is what the viewer was actually watching.
      const at = heldPos()
      noteRecover('quality', at, v?.currentTime || 0)
      // The rendition being left is given up NOW. Left alone it counts as live for ninety seconds, so the size being asked
      // for was started over the box's conversion cap and starved for the rest of the episode (2026-11-04 14:53:55).
      const left = String(info?.url || '')
      if (left && play) fetch(`/api/stream/${play.torrentId}/${play.fileIndex}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: left }) }).catch(() => {})
      try { await loadInfo(info.audioIndex ?? 0, at) } catch (err) { fail(err.message) } finally { qSwitching = false }
    }
    /**
     * Auto: the picture ran dry three times in a minute and a half, or once for ten seconds, while nobody was seeking, AND
     * the box was not the reason -- it had the pieces ready and the bytes were still late. That is a connection slower than
     * the file -- what the logs showed on a 10.8 Mbit/s episode over Tailscale -- so the next size down is asked for. A
     * stall while ffmpeg was still making the piece is the box being behind, which a smaller size does not fix and makes
     * worse. Never stepped back up mid-episode: a size that flips back and forth stalls more than either.
     */
    function watchQuality(v) {
      // Only a wait a person would notice counts toward stepping the picture down. Sub-second gaps are what a copied
      // stream does while ffmpeg is a piece behind, and three of those in a row used to force a smaller cut -- which built
      // a whole second encode on a box already short of memory, and made the stalls worse rather than better.
      const MIN_STALL_MS = 3000
      let stalls = [], longT = null, since = 0
/* stall-begin */
/**
 * Was this stall the line's fault, or the box's? A stall is only evidence of a slow connection when the box HAD the piece
 * ready and the bytes still took too long. On 2026-11-04 the picture ran dry for 1-3.5 s a segment on gigabit ethernet
 * with the file already on the box's own disk: ffmpeg was behind, not the connection. Stepping down for that started a
 * second encoder from a new offset on the same four cores and made every following segment later -- 960 -> 720 -> 640.
 * `lateMs` is the server's own answer (how long it kept the player waiting); a quarter is generous, because a piece the
 * box spent most of the stall making was the box's fault whatever the line did.
 */
function stallBlamesLine(stallMs, lateMs) {
  const late = Number(lateMs)
  if (!(late > 0)) return true // no answer, or the box was on time: keep the old rule
  return late * 4 < Number(stallMs)
}
/* stall-end */
      const stepDown = () => {
        clearTimeout(longT); stalls = []
        if (qSetting() !== 'auto' || !alive || qSwitching) return
        const next = (info.qualities || []).find((h) => h < (info.quality || Infinity))
        if (!next) return
        clog('stepdown', {}, { from: info.quality ?? 'original', to: next })
        autoQuality = next
        flashNote(`Slow connection: switched to ${next}p`)
        switchQuality()
      }
      // A wait is measured from the moment the picture ran dry to the moment it had data again; anything shorter than
      // MIN_STALL_MS is smoothed through, with no change of source.
      // How late the box says it was in the last little while. Cheap, and only asked when a stall was bad enough to count,
      // so a healthy play never pays for it; an answer that does not come is treated as "on time" -- the old behaviour.
      const boxLateness = async (stallMs) => {
        if (!play) return 0
        try {
          const r = await api(`/api/stream/${play.torrentId}/${play.fileIndex}/late?within=${Math.min(60_000, Math.max(5_000, stallMs * 3))}`, null, undefined, 2500)
          return Number(r?.lateMs) || 0
        } catch { return 0 }
      }
      // A stall the box caused is not counted toward the three-in-ninety that steps the picture down, and does not step it
      // down on its own either. It is noted once, so the box's lateness is in the log next to a stall rather than beside it.
      let lateNoted = 0
      const noteBoxLate = (d, lateMs) => {
        if (Date.now() - lateNoted < 60_000) return
        lateNoted = Date.now()
        noteRecover(`box-late-${lateMs}`, heldPos(), v?.currentTime || 0)
      }
      const ended = async () => {
        const d = since ? Date.now() - since : 0
        since = 0
        clearTimeout(longT)
        if (d < MIN_STALL_MS) return
        const lateMs = await boxLateness(d)
        if (!stallBlamesLine(d, lateMs)) return noteBoxLate(d, lateMs)
        // Bailed out of while that request was out: the size may have changed under it.
        if (qSwitching || !alive || qSetting() !== 'auto') return
        const now = Date.now()
        stalls = stalls.filter((t) => now - t < 90_000).concat(now)
        if (stalls.length >= 3) stepDown()
      }
      v.addEventListener('seeking', () => { qQuietUntil = Math.max(qQuietUntil, Date.now() + 4000) })
      v.addEventListener('waiting', () => {
        if (!started || v.paused || Date.now() < qQuietUntil || qSetting() !== 'auto') return
        if (!since) since = Date.now()
        clearTimeout(longT)
        longT = setTimeout(async () => {
          if (!(v.readyState < 3 && !v.paused && Date.now() >= qQuietUntil)) return
          // Ten seconds without a picture is either a line that cannot carry the file or a box that is not making it.
          const lateMs = await boxLateness(10_000)
          if (!stallBlamesLine(10_000, lateMs)) return noteBoxLate(10_000, lateMs)
          if (v.readyState < 3 && !v.paused && Date.now() >= qQuietUntil) stepDown()
        }, 10_000)
      })
      // 'canplay' as well as 'playing': a wait that ends in a picture that is ready but not yet moving is over.
      for (const ev of ['playing', 'canplay']) v.addEventListener(ev, ended)
      v.addEventListener('emptied', () => { since = 0; clearTimeout(longT) })
    }

    /* Subtitles that are nearly right: − and + either side of CC move every line a quarter of a second earlier or later, and
       the server keeps that number per subtitle where it beats the automatic measurement (see subsync.ts). Held down they
       repeat the way a keyboard does -- a moment, then a steady walk -- because the usual miss is a second or two and eight
       presses is a lot of pressing. Walking back to 0 is the reset: the number goes, the measurement speaks for itself again
       and the readout disappears with it. (nudgeSub, not nudge: that one is the seek.) */
    const offText = () => `Subtitles ${subOff > 0 ? '+' : '−'}${(Math.abs(subOff) / 1000).toFixed(2).replace(/\.?0+$/, '')}s`
    function paintOff() {
      const el = $('#psubv')
      if (!el) return
      el.hidden = !subOff
      if (subOff) el.textContent = offText()
    }
    /* The track once more, from the same URL the server now shifts by the new offset. A text track carries no clock of its
       own, so a remount shows the change at once and leaves the picture where it is: nothing here seeks. */
    function remountSub(s) { if (!s || !alive) return; mountTrack(s); applySubs() }
    async function pushOff(s) {
      if (offBusy) { offAgain = true; return } // a held button: one request in the air, the last number wins
      offBusy = true
      try { await api('/api/sub/offset', { torrentId: play.torrentId, fileIndex: play.fileIndex, key: s.sync, offsetMs: subOff }) }
      catch { /* the number stays on screen and the next press sends it again; nothing about playing depends on it */ }
      offBusy = false
      if (offAgain) { offAgain = false; return pushOff(s) }
      // The episode can change while that request is out: a track for the one that has gone must not be put back afterwards,
      // or an online subtitle (every one of them is n = 'o') would be shown over the episode that replaced it.
      if (alive && engSub() === s) remountSub(s)
    }
    function nudgeSub(delta) {
      const s = engSub()
      if (!s?.sync) return
      const next = Math.min(30000, Math.max(-30000, subOff + delta))
      if (next === subOff) return
      subOff = next
      paintOff()
      clearTimeout(offT)
      offT = setTimeout(paintOff, 2600) // after a run of presses a zero readout goes away; a real offset stays while it shows
      void pushOff(s)
    }
    /* A phone holds them with a finger and a remote presses Enter on them, so both routes end in nudgeSub(): pointer presses
       repeat while held, and a click with no pointer behind it (e.detail 0: Enter, OK, the space bar) is one step. They are
       ordinary .p-btn stops in the bar, so the arrow keys already walk past them and html.tv styles them like the rest. */
    function wireNudge() {
      for (const [id, delta] of [['#psubm', -250], ['#psubp', 250]]) {
        const b = $(id)
        if (!b) continue
        let hold = null, rep = null
        const stop = () => { clearTimeout(hold); clearInterval(rep); hold = rep = null }
        b.onpointerdown = (e) => {
          e.preventDefault(); e.stopPropagation()
          nudgeSub(delta); wake()
          document.addEventListener('pointerup', stop, { once: true })
          document.addEventListener('pointercancel', stop, { once: true })
          hold = setTimeout(() => { rep = setInterval(() => nudgeSub(delta), 130) }, 420)
        }
        b.onpointerup = stop
        b.onpointerleave = stop
        b.onpointercancel = stop
        b.onclick = (e) => { e.stopPropagation(); if (e.detail === 0) { nudgeSub(delta); wake() } }
      }
      paintOff()
    }

    /* captions: CC is a switch, not a list. On means the English subtitles, off means none. */
    function wireSubMenu() {
      const btn = $('#pcc')
      applySubs()
      btn.onclick = (e) => {
        e.stopPropagation()
        const eng = engSub()
        if (!eng) return
        setSubs(subPick == null ? eng.n : null)
        btn.setAttribute('aria-pressed', String(subPick != null))
        dropFocus(); armQuiet()
      }
    }

    begin()
  }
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
 * A real keyboard (a TV with a keyboard remote) types into it as well, and "TV keyboard" brings up the system one for anyone
 * who prefers it (or wants to talk, where it has a microphone).
 */
function searchTvView() {
  return () => {
    const rows = ['abcdefghijklm', 'nopqrstuvwxyz', "0123456789'-."]
    const name = { "'": 'apostrophe', '-': 'hyphen', '.': 'period' }
    const key = (c) => `<button type="button" class="key" data-k="${c}" aria-label="${name[c] ?? c}">${c.toUpperCase()}</button>`
    let saved = ''; try { saved = sessionStorage.getItem('flix.tvq') || '' } catch { /* no storage */ }
    app.innerHTML = `<div class="pad page-top tvs">
      <div class="tvs-q" aria-live="polite"><span id="tvst"></span><i class="tvs-caret" aria-hidden="true"></i><span class="dim" id="tvsph">Search shows</span></div>
      <div class="tvs-kb" role="group" aria-label="Keyboard">
        ${rows.map((r) => `<div class="tvs-row">${[...r].map(key).join('')}</div>`).join('')}
        <div class="tvs-row"><button type="button" class="key wide" data-k=" " aria-label="Space">Space</button><button type="button" class="key wide" data-act="del" aria-label="Delete">Delete</button><button type="button" class="key wide" data-act="clear">Clear</button><button type="button" class="key wide" data-act="sys">TV keyboard</button></div>
      </div>
      <input class="field tvs-in" id="tvsin" type="search" aria-label="Search shows" autocomplete="off" enterkeyhint="search" hidden>
      <h2 class="sec" id="tvsh">Start typing to find a show</h2><div class="grid" id="tvsg"></div></div>`
    let v = saved, n = 0, t1 = 0, t2 = 0
    const txt = $('#tvst'), ph = $('#tvsph'), head = $('#tvsh'), grid = $('#tvsg'), sys = $('#tvsin')
    const paint = (list = [], q) => {
      head.textContent = list.length ? `${list.length} show${list.length === 1 ? '' : 's'} for “${q}”` : `No shows match “${q}”`
      grid.innerHTML = list.map((s, i) => tile(s, i)).join('')
    }
    const run = () => {
      clearTimeout(t1); clearTimeout(t2)
      const q = v.trim(), mine = ++n
      try { sessionStorage.setItem('flix.tvq', v) } catch { /* no storage */ }
      txt.textContent = v; ph.hidden = !!v
      if (!q) { grid.innerHTML = ''; head.textContent = 'Start typing to find a show'; return }
      // What Flix already knows lands almost at once; BTN's wider answer follows once the typing pauses.
      t1 = setTimeout(async () => { const r = await api('/api/series?q=' + encodeURIComponent(q) + '&local=1').catch(() => null); if (r && mine === n) paint(r.series, q) }, 150)
      if (q.length >= 2) t2 = setTimeout(async () => { const r = await api('/api/series?q=' + encodeURIComponent(q)).catch(() => null); if (r && mine === n) paint(r.series, q) }, 750)
    }
    const set = (x) => { v = x.slice(0, 40); sys.value = v; run() }
    app.querySelectorAll('.key').forEach((b) => b.onclick = () => {
      const act = b.dataset.act
      if (act === 'del') set(v.slice(0, -1))
      else if (act === 'clear') set('')
      else if (act === 'sys') { sys.hidden = false; sys.value = v; sys.focus() }
      else set(v + b.dataset.k)
    })
    sys.oninput = () => set(sys.value)
    // A keyboard attached to the TV types too (and Backspace deletes); the remote's own keys are left alone.
    const onKey = (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || /INPUT/.test(document.activeElement?.tagName)) return
      if (/^[a-z0-9]$/i.test(e.key)) { e.preventDefault(); set(v + e.key.toLowerCase()) }
      else if (e.key === ' ') { e.preventDefault(); set(v + ' ') }
      else if (e.key === 'Backspace') { e.preventDefault(); set(v.slice(0, -1)) }
    }
    addEventListener('keydown', onKey)
    const prev = cleanup
    cleanup = () => { prev?.(); removeEventListener('keydown', onKey); clearTimeout(t1); clearTimeout(t2) }
    run()
    $('.key[data-k="a"]')?.focus({ preventScroll: true }) // a remote starts on the keys
  }
}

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
    quietSaves(app)
    // The frost behind the tabs is only there while they are stuck under the top bar with content passing beneath them.
    // A marker just above the tabs: once it has gone under the top bar, the tabs are stuck. An observer, so nothing is measured while scrolling.
    const snav = $('.snav'), mark = document.createElement('div')
    mark.style.cssText = 'height:1px;margin-bottom:-1px'; snav?.before(mark)
    const io = 'IntersectionObserver' in window && snav ? new IntersectionObserver(([en]) => snav.classList.toggle('stuck', !en.isIntersecting && en.boundingClientRect.top < 80), { rootMargin: '-67px 0px 0px 0px' }) : null
    io?.observe(mark)
    const prevCleanup = cleanup
    cleanup = () => { prevCleanup?.(); io?.disconnect() }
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
  new MutationObserver(mark).observe(root, { childList: true, subtree: true })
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
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].map((g) => g * 1e9).find((s) => max * 1.08 / s <= 4) ?? 1e13
  const top = Math.max(step, Math.ceil((max * 1.05) / step) * step)
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0]
  const x = (t) => L + ((t - t0) / (t1 - t0 || 1)) * (W - L - R)
  const y = (b) => T + (1 - b / top) * (H - T - B)
  const unit = (b) => (top >= 1e12 ? (b / 1e12).toFixed(1) + ' TB' : Math.round(b / 1e9) + ' GB')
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
  const at = a && a !== document.body && root.contains(a) ? [...root.querySelectorAll(FOCUSABLE)].indexOf(a) : -1
  fn()
  if (at >= 0) [...root.querySelectorAll(FOCUSABLE)][at]?.focus({ preventScroll: true })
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
    const state = !disk ? '' : disk.free < Math.max(d.minFreeGb * 1e9, (d.minFreePct / 100) * disk.total) ? ['bad', 'Almost full'] : pct < d.warnFreePct ? ['warn', 'Getting low'] : ['ok', 'Healthy']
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
    const tposter = (id) => (id == null ? '<span class="tpost"></span>' : `<img class="tpost" src="/api/art/${id}/poster" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`)
    const chev = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>'
    // Show > season > episode, one line each. The Remove beside a show or a season takes only what everybody has watched
    // (and that has met BTN's seeding goal); Delete show takes the lot, behind a confirmation dialog.
    const gdel = (g, season, n, size, label, packs = 0) => `<button class="rm-btn" data-gdel="${g.seriesId}" data-season="${season == null ? '' : season}" data-count="${n}" data-packs="${packs}" data-size="${gb(size)}" title="${label}: ${eps(n)}, ${gb(size)}" aria-label="${label}: ${eps(n)}, ${gb(size)}">${trash}<span>${label}</span></button>`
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
      g.items.push({ x, c, held }); g.n[c]++; g.size[c] += held
      for (const f of x.packWatched ?? []) { g.items.push({ x, c: 'packEp', held: f.bytes, pk: f }); g.n.packEp++; g.size.packEp += f.bytes }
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
      if (p.skipped.length) lines.push(`Kept for now: ${p.skipped.slice(0, 4).map((k) => `${k.label} (${k.why})`).join(', ')}${p.skipped.length > 4 ? ` and ${p.skipped.length - 4} more` : ''}`)
      else if (p.why && p.watched > p.trimmed.length) lines.push(`Watched episodes can’t be removed yet: ${p.why}`)
      return lines.map((l) => `<span class="dim sm">${esc(l)}</span>`).join('')
    }
    const rowOf = ({ x, c, held, pk }) => {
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
      const own = g.items.filter((i) => !i.pk), done = own.filter((i) => (i.x.left ?? 0) === 0 && i.x.seedMet), total = own.reduce((n, i) => n + i.held, 0)
      const watched = g.n.both + g.n.packEp, unwatched = own.length - done.length
      return `<span class="trash" data-tm="${g.seriesId}"><button class="rm-btn icon" data-tmb="${g.seriesId}" aria-haspopup="menu" aria-expanded="false" title="Remove episodes of ${esc(g.name)}" aria-label="Remove episodes of ${esc(g.name)}">${trash}</button>
        <span class="menu tmenu" role="menu" hidden>
          ${watched ? `<button role="menuitem" data-gdel="${g.seriesId}" data-season="" data-count="${watched}" data-packs="${g.n.packEp}" data-size="${gb(g.size.both + g.size.packEp)}" title="Remove watched: ${eps(watched)}">${tick}Remove watched <span class="dim">${watched}</span></button>` : ''}
          ${`<button role="menuitem" data-gall="${g.seriesId}" data-name="${esc(g.name)}" data-count="${done.length}" data-still="${unwatched}" data-size="${gb(done.reduce((n, i) => n + i.held, 0) || total)}" data-unwatched="${done.filter((i) => i.c !== 'both').length}" title="Delete all of ${esc(g.name)}, watched or not">${trash}Delete all <span class="dim">${own.length}</span></button>`}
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
    $('#tmeter').innerHTML = disk ? `<div class="meter wide ${state[0] === 'ok' ? 'met' : ''}"><span><b>${gb(disk.free)}</b> free of ${gb(disk.total)} (${pct}%) <em class="state ${state[0]}">${state[1]}</em></span><div class="m"><i style="width:${100 - pct}%"></i></div></div>` : ''    // What is using the disk, biggest first, and where each one stands against BTN's seeding goal: the five biggest were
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
        const left = (x.left ?? 0) > 0
          ? `${x.progress != null ? Math.round(x.progress * 100) + '% downloaded' : 'still downloading'}${x.seedMet ? ' · seeding goal already met' : ''}`
          : finished ? `${x.seedNote || 'Seeding goal met'}${x.notWatched?.length ? ` · not watched yet by ${esc(x.notWatched.join(', '))}` : ''}${x.leaving_at ? ' · leaving soon' : ''}`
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
      <div class="dim sm" style="margin-top:8px">The diagnostic log records every play, error and slow moment. <a href="/api/admin/diag/download" download>Download the log</a> to send it on when something goes wrong.</div>`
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
    const ok = await askConfirm({
      title: `Remove ${b.dataset.label}?`,
      body: `<p>${esc(b.dataset.label)} (${esc(b.dataset.size)}) is part of a season pack. Removing it deletes the watched episode and <b>stops the pack seeding</b> from here on. BTN's seeding goal for it has already been met.</p><p class="dim">Episodes of the pack nobody has watched yet stay on the server. Playing a removed episode again downloads it again.</p>`,
      confirm: 'Remove and stop seeding',
    })
    if (!ok) { b.focus({ preventScroll: true }); return }
    busy(b, true)
    try {
      const r = await api(`/api/admin/downloads/${b.dataset.trim}/trim`, { files: [Number(b.dataset.idx)] })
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
  document.addEventListener('click', (e) => { if (!e.target.closest?.('.trash')) closeTrash() })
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
    const d = await api('/api/admin/downloads').catch(() => data)
    lastHealth = await api('/api/admin/health').catch(() => lastHealth)
    const rp = (await api('/api/admin/reports').catch(() => ({ reports: [] }))).reports
    // Not while a Remove is waiting for its second press: the redraw would put the button back and lose the first one.
    if (root.querySelector('[data-sure="1"]')) return
    keepFocus(root, () => { draw(d); reports(rp) })
  }, 15000)
  const t2 = setInterval(loadChart, 300000)
  let rz; const onResize = () => { clearTimeout(rz); rz = setTimeout(() => chartData && storageChart($('#tchart'), chartData), 150) }
  addEventListener('resize', onResize)
  cleanup = () => { clearInterval(t); clearInterval(t2); clearTimeout(rz); removeEventListener('resize', onResize) }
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
    // A click anywhere else closes an open Manage menu.
    if (!root.dataset.menus) { root.dataset.menus = '1'; addEventListener('click', () => root.querySelectorAll('.pmenu:not([hidden])').forEach((m) => { m.hidden = true; m.parentElement.querySelector('.pmore')?.setAttribute('aria-expanded', 'false') })) }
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

/** How well the box has done at rating its shows, and what is feeding it: the answer to "why does this show have no stars". */
async function ratingStatus(el) {
  if (!el) return
  const n = (x) => Number(x).toLocaleString()
  try {
    const r = await api('/api/admin/ratings')
    const sources = [r.omdb.configured ? `OMDb (${n(r.omdb.today)} of ${n(r.omdb.cap)} lookups used today)` : 'OMDb: no key', r.tmdb ? 'TMDB' : 'TMDB: no key', r.tvmaze ? 'TVmaze' : ''].filter(Boolean).join(' · ')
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
    ratingStatus($('#rstat'))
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
const mb = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.max(1, Math.round(n / 1048576)) + ' MB')

/** Your own account: your colour, the name, the password. Each part saves on its own. */
function profileView() {
  return () => {
    app.innerHTML = `<div class="pad page-top prof"><h1 class="stitle">Profile</h1>
      <p class="dim" style="margin:4px 0 20px">Everything here is yours alone on this Flix.</p>
      <h2 class="sec" style="margin-top:0">Your colour</h2>
      <div class="avgrid">${AVATARS.map((id) => `<button class="avpick" data-av="${id}" aria-pressed="${me.avatar === id}" aria-label="${AV_TONES[id][0]}" title="${AV_TONES[id][0]}">${avMark(id, me.name)}</button>`).join('')}</div>
      <p class="dim" id="avmsg" style="margin:8px 0 0;font-size:14px">Your initial, in the colour you pick, is how you appear beside your name and on “Who’s watching?”.</p>
      <h2 class="sec">On this device</h2>
      <label class="prefrow"><input type="checkbox" id="pprev"${previewsOn() ? ' checked' : ''}><span><b>Play trailer previews</b><span class="dim"> on the Home billboard, and when you press and hold a show. They are streamed from YouTube, so turn this off to keep Flix from contacting it.</span></span></label>
      <label class="prefrow"><input type="checkbox" id="psting"${store.get('sting', true) !== false ? ' checked' : ''}><span><b>Play the Flix sound</b><span class="dim"> when an episode opens.</span></span></label>
      ${(() => { const n = Object.values(store.get('autoskip', {})).filter((x) => x === 1).length; return n ? `<div class="prefrow" id="pautoskip"><span><b>Skipping intros</b><span class="dim"> automatically for ${n} show${n === 1 ? '' : 's'} on this device.</span></span><button class="btn" id="pautostop" type="button">Stop</button></div>` : '' })()}
      <h2 class="sec">Name</h2>
      <form id="nform" class="pform"><input class="field" name="name" value="${esc(me.name)}" autocomplete="username" maxlength="32" required><button class="btn">Save name</button><div class="err" id="nerr" role="alert"></div></form>
      <h2 class="sec">Password</h2>
      <form id="pform" class="pform">${me.hasPassword === false ? '' : '<input class="field" name="current" type="password" placeholder="Current password" autocomplete="current-password" required>'}<input class="field" name="next" type="password" placeholder="New password (8+ characters)" autocomplete="new-password" required><button class="btn">Change password</button><div class="err" id="perr" role="alert"></div><p class="dim" style="font-size:14px;margin:2px 0 0">Changing it signs out every other device.</p></form></div>`

    $('#pprev').onchange = (e) => store.set('previews', e.target.checked)
    $('#psting').onchange = (e) => store.set('sting', e.target.checked)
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
            <span class="etxt"><span class="en">${esc(m.label)}${m.episodeTitle ? ' · ' + esc(m.episodeTitle) : ''}</span><span class="es">${mb(m.size)} · 1080p or lower${m.watched ? ' · Watched' : ''}</span></span>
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
    // Progress ticks come many times a second; the page only changes when an episode lands (or one more starts or stops).
    let seen = items.map((m) => m.id).join() + '|' + dl.active.size
    const on = async () => {
      if (!alive) return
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
    app.innerHTML = `<div class="player" id="pl"><div class="p-top"><a class="icon-btn" href="#/downloads" aria-label="Back">${I.back}</a><div class="p-title"><b>${esc(m.seriesName || '')}</b><span>${esc(m.label)}${m.episodeTitle ? ' · ' + esc(m.episodeTitle) : ''}</span></div></div>
      <div id="vw"><video controls autoplay playsinline poster="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==">${m.subs.map((t, i) => `<track kind="${t.forced ? 'forced' : 'subtitles'}" src="${esc(t.url)}" srclang="${esc(t.lang === 'und' ? 'en' : t.lang.slice(0, 2))}" label="${esc(t.label)}"${i === 0 ? ' default' : ''}>`).join('')}</video></div></div>`
    const pl = $('#pl'), v = $('video')
    v.querySelectorAll('track').forEach(liftCues)
    let idleT = null, last = 0
    const wake = () => { pl.classList.remove('idle'); clearTimeout(idleT); idleT = setTimeout(() => { if (!v.paused) pl.classList.add('idle') }, 3000) }
    pl.addEventListener('mousemove', wake); pl.addEventListener('touchstart', wake, { passive: true }); wake()
    v.src = dl.videoUrl(id)
    if (m.position > 5) v.addEventListener('loadedmetadata', () => { v.currentTime = m.position }, { once: true })
    const save = (ended) => dl.saveProgress(id, v.currentTime, v.duration || m.duration, ended).then(() => syncDownloads()).catch(() => {})
    v.ontimeupdate = () => { if (Date.now() - last > 10000) { last = Date.now(); save(false) } }
    v.onpause = () => save(false)
    v.onended = () => { save(true); go('#/downloads') }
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
    cleanup = () => { clearTimeout(idleT); removeEventListener('keydown', key); if (v.currentTime) dl.saveProgress(id, v.currentTime, v.duration || m.duration, false).catch(() => {}); top.hidden = !me; if (document.fullscreenElement) document.exitFullscreen?.() }
  }
}

/** What was watched offline goes to the server once it can be reached, so "Continue watching" and "watched" stay right on every device. */
function syncDownloads() {
  return dl.syncPending((m) => api('/api/progress', { torrentId: m.torrentId, fileIndex: m.fileIndex, position: m.pending.position, duration: m.pending.duration, ended: m.pending.ended }))
}
addEventListener('online', () => syncDownloads().catch(() => {}))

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
  let left = isGate ? 15 : 5
  clearTimeout(retryT)
  const tick = () => {
    const el = $('#ocd'); if (el) el.textContent = left > 0 ? `Trying again in ${left}s` : 'Trying now…'
    if (left-- <= 0) return route()
    retryT = setTimeout(tick, 1000)
  }
  tick()
}

/** Admins see a red/amber strip on any page when something needs attention (BTN refused us, disk full, engine down). */
const HB_KEY = 'flix.hb.dismissed'
const hbKey = (i) => `${i.level}|${i.title}`
function hbDismissed() { try { return new Set(JSON.parse(sessionStorage.getItem(HB_KEY) || '[]')) } catch { return new Set() } }

async function healthBanner() {
  document.getElementById('hb')?.remove()
  const h = await api('/api/admin/health').catch(() => null)
  const seen = hbDismissed()
  // banner === false: Settings-only issues (reported problems) never get a strip over the page.
  const bad = (h?.issues ?? []).filter((i) => i.level !== 'info' && i.banner !== false && !seen.has(hbKey(i)))
  if (!bad.length || $('.player') || location.hash.startsWith('#/settings')) return
  const first = bad[0]
  const el = document.createElement('div')
  el.id = 'hb'; el.className = 'hbanner ' + first.level + (location.hash.startsWith('#/settings') ? ' static' : '')
  el.innerHTML = `<a class="hbmain" href="${esc(first.link || '#/settings')}"><b>${esc(first.title)}</b> ${esc(first.detail)}${bad.length > 1 ? ` <span>(+${bad.length - 1} more)</span>` : ''}</a>${first.title === 'Storage almost full' ? '<button type="button" class="hbfree">Remove all Watched+Seeded</button>' : ''}<button type="button" class="hbx" aria-label="Dismiss" title="Dismiss">&times;</button>`
  // The low-space strip can clear itself: every episode everybody has finished and that has done its seeding, across every
  // show. The seeding gate is the server's (the same rule as Remove beside a show), so this button never deletes more.
  el.querySelector('.hbfree')?.addEventListener('click', async (e) => {
    const b = e.currentTarget
    b.disabled = true; b.textContent = 'Removing…'
    try {
      const r = await api('/api/admin/downloads/remove-watched-seeded', {})
      flashNote(`Removed ${r.removed} watched episode${r.removed === 1 ? '' : 's'}, ${gb(r.freed)} freed${r.failed.length ? `; ${r.failed.length} could not go` : ''}`)
      el.remove()
      healthBanner().catch(() => {})
    } catch (err) {
      b.disabled = false; b.textContent = 'Remove all Watched+Seeded'
      flashNote(err.message)
    }
  })
  el.querySelector('.hbx').addEventListener('click', () => {
    const s = hbDismissed()
    for (const i of bad) s.add(hbKey(i))
    try { sessionStorage.setItem(HB_KEY, JSON.stringify([...s])) } catch {}
    el.remove()
  })
  app.prepend(el)
}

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
function focusStops() {
  const out = []
  // A rail wholly above the screen or more than the look-ahead below it holds no stop, so its ten posters are never measured
  // one by one: on Home that is most of the page, and every measurement on every press is time a TV's chip spends before it
  // can draw the highlight.
  const far = new Set()
  // A band above the screen counts as well: Up from the first rail must find the billboard's buttons even when the page has scrolled
  // them out of sight (it used to skip them and land on the search box, which on a television raises the keyboard).
  const above = -innerHeight * 0.9
  for (const w of document.querySelectorAll('.rowwrap')) { const r = w.getBoundingClientRect(); if (r.bottom <= above || r.top >= innerHeight + 400) far.add(w) }
  for (const n of (document.querySelector('.pin-modal') || document.querySelector('#top > .menu:not(.out)') || document).querySelectorAll(FOCUSABLE)) { // a PIN box traps the remote: nothing behind it
    if (far.size && far.has(n.closest('.rowwrap'))) continue
    if (n.closest('[hidden]') || n.classList.contains('arrow')) continue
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
const glides = new WeakMap()
/** How far a glide still in flight has the scroller's content drawn from where it really is (0 with none). */
function glideOffset(sc) {
  const g = glides.get(sc)
  if (!g) return 0
  const t = getComputedStyle(g.els[0]).transform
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
  const els = box === window ? [app] : [...sc.children]
  if (rmq.matches || Math.abs(start) < 2 || !els.length || !els[0].animate) return
  const anims = els.map((el) => el.animate([{ transform: `translate${axis}(${start}px)` }, { transform: 'none' }], { duration: GLIDE_MS, easing: GLIDE_EASE }))
  const g = { els, anims, axis }
  glides.set(sc, g)
  anims[0].onfinish = () => { if (glides.get(sc) === g) glides.delete(sc) }
}

function revealStop(el) {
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
  // Then the page: only when the row is near an edge, and then by enough to put it a little above the middle, with room
  // for its title below -- rather than the least that shows the poster, which left the row jammed against the bottom
  // with its name cut off. A short eased glide on a computer; on a television easeScroll's glide, which the graphics chip
  // draws, because a scroll eased by script or by the browser's smooth scroll is what a TV's chip could not keep up with.
  const edge = isTv ? Math.max(180, innerHeight * 0.2) : Math.min(140, innerHeight * 0.16)
  if (r.top < edge || r.bottom > innerHeight - edge - 40) {
    const want = r.top + r.height / 2 - innerHeight * 0.42
    if (isTv) easeScroll(window, 'scrollTop', scrollY + want)
    else scrollBy({ top: want, behavior: rmq.matches ? 'auto' : 'smooth' })
  }
}
// The column the highlight was last moved along, kept across Up and Down so a trip over a short row and back lands where
// it started instead of drifting toward the middle. Cleared by any sideways move or by focus arriving from elsewhere.
let stickyX = null, stickyEl = null

addEventListener('keydown', (e) => {
  // Already handled where it happened (the PIN box closing itself on Escape): going back a page as well was a second action.
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || $('.player')) return
  const el = document.activeElement
  const typing = el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)
  // Back on a remote, while the search field has the keyboard: put the keyboard away first, leave the page alone.
  if ((e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') && typing) { el.blur(); e.preventDefault(); return }
  const openMenu = document.querySelector('#top > .menu:not(.out)')
  if (openMenu && (e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack')) { e.preventDefault(); closeMenu(openMenu); $('#av')?.focus({ preventScroll: true }); return }
  if (document.querySelector('.pin-modal') && !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return // the PIN box has its own Back
  if ((e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') && !typing && backToTop()) { e.preventDefault(); return }
  if ((e.key === 'Escape' || e.key === 'BrowserBack' || e.key === 'GoBack') && !typing && location.hash.length > 2) { history.back(); return }
  const dir = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key]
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
  const stops = focusStops(), inBar = (st) => !!st.el.closest('#top')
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
  if (!best) return
  e.preventDefault()
  best.focus({ preventScroll: true })
  // The remembered column carries a round trip over a short row, but it never STARTS at the top bar or the billboard: from the avatar
  // in the far corner it sent the next Down to the card at the far right of the first rail.
  const carried = dy && stickyX != null && stickyEl === el
  stickyX = dy ? (carried ? ox : el.closest?.('#top, .hero, .s-hero') ? null : ox) : null; stickyEl = dy && stickyX != null ? best : null
  revealStop(best)
  // A remote's OK on a text field has to raise the on-screen keyboard: the focus above happens inside a key event, which
  // is what lets a WebView show it, but a field that already had focus never raises it again.
  if (/^(INPUT|TEXTAREA)$/.test(best.tagName)) { try { best.setSelectionRange?.(best.value.length, best.value.length) } catch {} }
})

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
  window.scrollTo({ top: v.y, behavior: 'instant' })
  let el = null
  try { el = v.at?.sel ? app.querySelector(v.at.sel) : v.at ? app.querySelectorAll('.rowwrap')[v.at.row]?.querySelectorAll('.row-scroll > *')[v.at.idx] : null } catch { /* a selector that no longer parses */ }
  if (el && !el.matches(FOCUSABLE)) el = [...el.querySelectorAll(FOCUSABLE)][Math.max(0, v.at?.sub ?? 0)] ?? el.querySelector(FOCUSABLE) // a card: the stop inside it
  if (!el) return
  el.focus({ preventScroll: true })
  el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'instant' }) // the rail it sits in is brought round to it
}
let staleShell = false
async function route() {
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
  const fromHash = lastHash
  lastHash = location.hash
  if (location.hash.startsWith('#/play/') && !fromHash?.startsWith('#/play/')) playerOrigin = fromHash
  const token = ++navToken
  let st
  try { st = await api('/api/me', null, 'GET', 15000) } catch (e) {
    if (token !== navToken) return
    // Can't reach Flix but there are episodes saved on this device: that is what the app shows, and they play without the server.
    if (!e.gate && canDownload && (await dl.list()).length) {
      const [p0, p1] = location.hash.slice(1).split('?')[0].split('/').filter(Boolean)
      const render = p0 === 'offplay' && p1 ? await offlinePlayView(p1) : await downloadsView(true)
      if (token !== navToken) return
      clearTimeout(retryT); retryT = setTimeout(() => { if (!$('video')) route() }, 15000)
      return swap(render)
    }
    offlineView(e.message, !!e.gate)
    return
  }
  me = st.user
  myState = st
  if (me && !logHelloSent) { logHelloSent = true; logHello() }
  if (me && !profiles().some((p) => p.name === me.name)) rememberProfile()
  else if (me) syncProfileAvatar()
  renderTop()
  syncDownloads().catch(() => {})
  top.classList.toggle('solid', scrollY > 30)
  const [path, query] = location.hash.slice(1).split('?')
  const parts = path.split('/').filter(Boolean)
  if (parts[0] === 'join' && parts[1]) return swap(joinView(parts[1]))
  if (parts[0] === 'profiles' && profiles().length) return swap(profilesView())
  if (!me || parts[0] === 'signin') { if (token === navToken) return swap(authView(!me && st.needsSetup)); return }
  // A shared device asks who is watching each time the app is opened.
  if (profiles().length > 1 && !picked() && parts[0] !== 'play' && parts[0] !== 'offplay') { markPicked(); return swap(profilesView()) }
  // Opening a show can take a moment on the server. Show the placeholder at once rather than leave the old page up, which looks like the tap did nothing.
  const slow = setTimeout(() => { if (token === navToken) { window.scrollTo({ top: 0, behavior: 'instant' }); app.innerHTML = skeleton(parts[0] === 'series' ? 'series' : 'home') } }, app.innerHTML.trim() ? 120 : 200)
  try {
    let render
    if (parts[0] === 'series') render = await seriesView(parts[1])
    else if (parts[0] === 'play') render = playView(parts[1], parts[2], parts[3])
    else if (parts[0] === 'profile') render = profileView()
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
    await swap(render)
    if (arrived && viewState.has(location.hash) && parts[0] !== 'play') restoreView(viewState.get(location.hash))
    if (me.is_admin && parts[0] !== 'play') healthBanner()
  } catch (e) {
    clearTimeout(slow)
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

/**
 * Where a source that has to be built again must open, in one place and never behind where the play already was.
 *
 * `clock` is the element's own currentTime, and it is the least trustworthy number here: a MediaSource swap, a decoder that
 * dropped the media and a recovery that arrives a moment too late all leave it at 0 while the show is twenty minutes in.
 * So the position this play has actually reached (`held`) and the place the server holds for the file (`saved`) are kept
 * beside it, and the answer is the furthest of them -- a recovery can go forward to where the viewer is, never back to
 * where the file starts. `asked` is what the caller passed and only counts while nothing else is known: a retry that says
 * 0:00 because no frame has played yet must not reopen at the start.
 *
 * Measured 2026-11-04 14:11: an episode at 0:28 had its element re-initialised and came back at 0:00.
 */
/* resume-hold */
function resumePoint(p) {
  const clock = Number(p.clock) > 1 ? Number(p.clock) : 0
  const held = Number(p.held) > 1 ? Number(p.held) : 0
  const saved = Number(p.saved) > 5 ? Number(p.saved) : 0
  const asked = Number(p.asked) > 5 ? Number(p.asked) : 0
  const live = Math.max(clock, held)
  if (live > 1) return live
  const kept = Math.max(held, saved)
  return kept > 1 ? kept : asked
}
/* end-resume-hold */

/**
 * Report what the player felt, so a hitch has a time on both ends: the browser knows it ran dry and when, the server knows
 * who it was waiting on. Only a stall, a seek and a coarse resolution change are sent -- never every tick -- so this costs
 * a handful of small requests an evening and nothing while the picture is fine.
 */
function watchStalls(v, getPlay) {
  let last = 0
  let waitingSince = 0
  const send = (kind, extra) => {
    const now = Date.now()
    // A stall fires waiting, stalled and suspend in a burst; one report is the story. An error is never the burst: it went
    // out under the same 1.5 s rule, and an error that came straight after a stall was dropped from the log.
    if (kind !== 'error' && now - last < 1500) return
    last = now
    const ahead = (() => { try { for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime && v.currentTime <= v.buffered.end(i)) return Math.round((v.buffered.end(i) - v.currentTime) * 10) / 10; return 0 } catch { return 0 } })()
    api('/api/diag/client', { kind, at: Math.round(v.currentTime * 10) / 10, bufferedAhead: ahead, height: v.videoHeight || null, width: v.videoWidth || null, paused: v.paused, readyState: v.readyState, torrentId: getPlay?.()?.torrentId ?? null, fileIndex: getPlay?.()?.fileIndex ?? null, ...extra }).catch(() => {})
  }
  v.addEventListener('waiting', () => { waitingSince = Date.now(); send('stall') })
  v.addEventListener('stalled', () => send('stalled'))
  v.addEventListener('seeking', () => send('seek'))
  v.addEventListener('error', () => send('error', { code: v.error?.code ?? null, message: String(v.error?.message ?? '').slice(0, 300),
    ctx: { networkState: v.networkState, src: String(v.currentSrc || '').split('?')[0].split('/').slice(-3).join('/'), duration: Number.isFinite(v.duration) ? Math.round(v.duration) : null, buffered: (() => { try { const r = []; for (let i = 0; i < v.buffered.length && i < 6; i++) r.push(`${v.buffered.start(i).toFixed(1)}-${v.buffered.end(i).toFixed(1)}`); return r } catch { return [] } })() } }))
  v.addEventListener('playing', () => { if (waitingSince && Date.now() - waitingSince > 400) send('recovered', { stalledForMs: Date.now() - waitingSince }); waitingSince = 0 })
  // A resolution the browser settled on well below the file's told us it fell back to a lower rendition.
  let lowest = null
  v.addEventListener('resize', () => { const h = v.videoHeight || 0; if (h && (lowest == null || h < lowest)) { lowest = h; if (h <= 480) send('low-res', {}) } })
}
