/**
 * The TV app's own player, under the web app's controls.
 *
 * A browser has no AC-3 / E-AC-3 decoder, so in a WebView every 5.1 WEB-DL had to be played as a playlist with its sound
 * converted on the box (folded to stereo, and slow to start from a cold drive: 34-70 s on 2026-11-18). The Android TV app
 * has ExoPlayer instead (android/.../NativeVideo.java), which hands the untouched Dolby track to the television. So in the
 * app on a TV, /info is told the device takes ac3 and eac3 (nativeAudio below), the box serves the file as it is, and the
 * episode is played by the native player on a surface BEHIND the page, which is made transparent over it.
 *
 * Nothing in the player was rewritten for it. makeNative() takes the ordinary <video> element the player already made and
 * answers the parts of HTMLMediaElement the player uses -- src, currentTime, paused, play(), buffered, readyState, the
 * events -- from the native player, dispatching the same events on the same element. Subtitles are the <track> elements the
 * player already adds, read here and drawn over the picture, since the element's own renderer runs off a clock that never
 * moves. If the native player fails, it says so once (nativeAudio() then reports nothing for the rest of the page's life)
 * and the player's ordinary error path asks /info again, which this time answers with the converted playlist.
 */

/* The app's bridges as message ports: the same code as android/app/src/main/assets/flix-bridge.js (a test holds the two
   equal). The app injects it itself where its WebView can; this runs it for one that cannot, and leaves alone a bridge
   that is already there (an object from an older app, or the app's own injection). */
/* bridge-shim */
;(function (w) {
  // The Android app's bridges, where its WebView hands them only to the main frame of the Flix server
  // (WebViewCompat.addWebMessageListener, see android/.../PageBridge.java): there the app gives the page a message port
  // per bridge (__FlixNativePort, ...) instead of an object, and this turns each port back into the object the page
  // calls (window.FlixNative.load(...), ...). The app injects it before the page's own scripts, and nativevideo.js runs
  // the same code again for an app that cannot inject it; either way a bridge that is already there is left alone. Only
  // caps() answers: the app sends its answer once, and caps() is null until it has come.
  var api = { FlixNative: ['load', 'play', 'pause', 'seek', 'stop'], FlixMedia: ['ready', 'state', 'end'], FlixCar: ['immersive'] }
  Object.keys(api).forEach(function (name) {
    var port = w['__' + name + 'Port']
    if (!port || w[name]) return
    var send = function (m, a) { try { port.postMessage(JSON.stringify({ m: m, a: a })) } catch (e) { /* the app is going */ } }
    var o = {}
    api[name].forEach(function (m) { o[m] = function () { send(m, Array.prototype.slice.call(arguments)) } })
    if (name === 'FlixNative') {
      var waiting = []
      o.caps = function () { return typeof w.__flixCaps === 'string' ? w.__flixCaps : null }
      o.whenCaps = function (f) { if (o.caps() !== null) f(); else waiting.push(f) }
      port.addEventListener('message', function (e) {
        var r
        try { r = JSON.parse(e.data) } catch (x) { return }
        if (!r || r.m !== 'caps' || typeof r.r !== 'string') return
        w.__flixCaps = r.r
        waiting.splice(0).forEach(function (f) { try { f() } catch (x) { /* one waiter must not stop the rest */ } })
      })
      if (o.caps() === null) send('caps', [])
    }
    w[name] = o
  })
})(window)
/* end-bridge-shim */

const bridge = () => (typeof window !== 'undefined' && window.FlixNative) || null
let broken = false
let codecs = null

/**
 * The sound codecs this device's own player takes as they are, for /info's `cv`. Empty in a browser and after a failure.
 * Through a message port the app answers a moment after the page starts (caps() is null until then): that is not taken as
 * "none", so a later call asks again. nativeReady() waits for the answer.
 */
export function nativeAudio() {
  if (broken) return []
  if (codecs) return codecs
  const b = bridge()
  if (!b) return (codecs = [])
  let raw
  try { raw = b.caps() } catch { return (codecs = []) }
  if (raw == null) return []
  try { codecs = (JSON.parse(raw).audio || []).filter((c) => typeof c === 'string') } catch { codecs = [] }
  return codecs
}

/** Resolves once the app has said which codecs it plays: at once in a browser or with the older bridge, else within 2 s. */
export function nativeReady() {
  const b = bridge()
  if (broken || codecs || !b?.whenCaps) return Promise.resolve()
  return new Promise((done) => { const t = setTimeout(done, 2000); b.whenCaps(() => { clearTimeout(t); done() }) })
}

/** Whether a play the box marked `native` can go to the device's player now. */
export const nativeOk = () => nativeAudio().length > 0

let current = null
window.__flixNative = (snap) => { try { current?.onSnap(snap) } catch { /* a bad message must not take the page down */ } }

/* vtt-text */
const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f' }
/**
 * A cue's text as it reads: its tags (<i>, <c.yellow>, <00:01.000>) taken out and its character references turned back
 * into the characters. ffmpeg writes "&" as "&amp;" and "<" as "&lt;" in WebVTT, and those used to reach the screen as
 * written -- then escaped once more by the painter, so "Tom & Jerry" read "Tom &amp; Jerry".
 */
export function vttText(raw) {
  return String(raw ?? '').replace(/<[^>]*>/g, '').replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m
    }
    return ENTITY[e.toLowerCase()] ?? m
  }).trim()
}

/** WebVTT as [{ start, end, text }], seconds. Only what the player shows: the timing line and the text under it. */
export function parseVtt(text) {
  const out = []
  const t = (s) => { const p = s.trim().split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1] }
  for (const block of String(text).replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n')
    const i = lines.findIndex((l) => l.includes('-->'))
    if (i < 0) continue
    const [a, b] = lines[i].split('-->')
    const start = t(a), end = t(b.trim().split(/\s+/)[0])
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    out.push({ start, end, text: vttText(lines.slice(i + 1).join('\n')) })
  }
  return out
}
/* end-vtt-text */

/** A browser cue's text as it reads (see vttText): the browser's own reading where it offers one. */
export function cueText(c) {
  try { const f = c.getCueAsHTML?.(); if (f) return (f.textContent ?? '').trim() } catch { /* not a VTTCue */ }
  return vttText(c?.text)
}

/**
 * Errors that say the TELEVISION took something back, not that this file cannot be played: Android reclaims the video
 * decoder from a player that has sat paused (2026-11-30: paused 18:52, ERROR_CODE_DECODING_RESOURCES_RECLAIMED at 18:58),
 * and a decoder or the audio output can fail to come up for a moment while something else lets go of it. The same file
 * plays again once it is simply reopened, so these reopen it where it was instead of giving up on the native player for the
 * rest of the page -- which dropped the episode to the converted playlist, slower to start and with its 5.1 folded to stereo.
 */
const TRANSIENT_NATIVE = /RESOURCES_RECLAIMED|DECODER_INIT_FAILED|DECODER_QUERY_FAILED|AUDIO_TRACK_INIT_FAILED|AUDIO_TRACK_WRITE_FAILED/
/** At most this many reopenings in RESTART_WINDOW_MS; past that the error is real and the player falls back as before. */
const MAX_RESTARTS = 2, RESTART_WINDOW_MS = 120_000

/** Make `el` play through the device's own player. Returns false when there is none. */
export function makeNative(el) {
  const b = bridge()
  if (!b || el.__native) return false
  current?.el.__unnative?.()
  const s = { src: '', pos: 0, at: performance.now(), dur: NaN, buf: 0, playing: false, pwr: !!el.autoplay, st: 1, w: 0, h: 0, err: null,
    seeking: false, seekTo: 0, seekId: 0, seekAt: 0, ended: false, metaSaid: false, dataSaid: false, ready: false, vol: 1, muted: false, lastPwr: undefined }
  const fire = (type) => el.dispatchEvent(new Event(type))
  /** When this source was last reopened after a transient error (see TRANSIENT_NATIVE). A new source starts afresh. */
  let restarts = []
  const clock = () => {
    if (s.seeking) return s.seekTo
    const t = s.pos + (s.playing ? (performance.now() - s.at) / 1000 : 0)
    return Number.isFinite(s.dur) && s.dur > 0 ? Math.min(t, s.dur) : t
  }
  const def = (name, get, set) => Object.defineProperty(el, name, { configurable: true, get, ...(set ? { set } : {}) })
  const val = (name, value) => Object.defineProperty(el, name, { configurable: true, writable: true, value })
  const reset = () => Object.assign(s, { lastPwr: undefined, pos: 0, at: performance.now(), dur: NaN, buf: 0, playing: false, st: 1, w: 0, h: 0, err: null, seeking: false, ended: false, metaSaid: false, dataSaid: false, ready: false })

  def('src', () => s.src, (u) => {
    const url = u ? new URL(String(u), location.href).href : ''
    reset()
    restarts = []
    s.src = url
    if (!url) { b.stop(); document.documentElement.classList.remove('native-video'); return }
    s.pwr = !!el.autoplay
    document.documentElement.classList.add('native-video')
    b.load(url, 0, s.pwr)
    fire('loadstart')
  })
  def('currentSrc', () => s.src)
  def('srcObject', () => null, () => {})
  def('currentTime', clock, (t) => {
    const at = Math.max(0, Number(t) || 0)
    s.seekTo = at; s.seeking = true; s.seekId++; s.seekAt = performance.now(); s.ended = false
    fire('seeking')
    b.seek(at, s.seekId)
  })
  def('duration', () => s.dur)
  def('paused', () => !s.pwr)
  def('ended', () => s.ended)
  def('seeking', () => s.seeking)
  def('readyState', () => (!s.src ? 0 : s.st === 3 || s.st === 4 ? 4 : s.ready ? 2 : s.metaSaid ? 1 : 0))
  def('networkState', () => (s.src ? 2 : 0))
  def('videoWidth', () => s.w)
  def('videoHeight', () => s.h)
  def('error', () => s.err)
  def('buffered', () => { const end = Math.max(s.buf, s.playing ? clock() : 0); return { length: s.src && end > 0 ? 1 : 0, start: () => 0, end: () => end } })
  def('volume', () => s.vol, (x) => { s.vol = Number(x); fire('volumechange') })
  def('muted', () => s.muted, (x) => { s.muted = !!x; fire('volumechange') })
  val('fastSeek', undefined)
  val('requestVideoFrameCallback', undefined)
  val('play', () => { if (!s.pwr) { s.pwr = true; fire('play') } if (s.ended) { s.ended = false; b.seek(0, ++s.seekId) } b.play(); return Promise.resolve() })
  val('pause', () => { if (s.pwr) { s.pwr = false; fire('pause') } b.pause() })
  val('load', () => { if (!s.src) { b.stop(); fire('emptied') } })
  const getAttr = HTMLElement.prototype.getAttribute, rmAttr = HTMLElement.prototype.removeAttribute
  val('getAttribute', (n) => (n === 'src' ? s.src || null : getAttr.call(el, n)))
  val('removeAttribute', (n) => { if (n === 'src') { s.src = ''; reset(); b.stop(); document.documentElement.classList.remove('native-video') } else rmAttr.call(el, n) })
  el.classList.add('n-native')

  // Subtitles: the player's own <track> elements, read here and drawn in a layer over the picture. The browser loads a
  // track itself as soon as it is switched on, so its cues are taken from there rather than fetched a second time; only a
  // track the browser could not load, or has not loaded five seconds after it was switched on, is fetched here.
  const layer = document.createElement('div')
  layer.className = 'n-cues'
  el.parentElement?.appendChild(layer)
  const fetchCues = (t) => {
    if (t.__fetched || !t.src) return
    t.__fetched = true
    fetch(t.src, { cache: 'no-store' }).then((r) => r.text()).then((x) => { if (!t.__cues?.length) { t.__cues = parseVtt(x); paintCues() } }).catch(() => {})
  }
  const read = (t) => {
    if (t.__wired || !t.src) return
    t.__wired = true
    const take = () => {
      const list = t.track?.cues
      if (!list) return
      t.__cues = [...list].map((c) => ({ start: c.startTime, end: c.endTime, text: cueText(c) }))
      paintCues()
    }
    t.addEventListener('load', take)
    t.addEventListener('error', () => fetchCues(t))
    if (t.readyState === 2) take() // HTMLTrackElement.LOADED: it came in before this looked
  }
  let painted = ''
  const paintCues = () => {
    const now = clock()
    const lines = []
    for (const t of el.querySelectorAll('track')) {
      if (t.track?.mode !== 'showing') continue
      if (!t.__cues) {
        t.__shownAt ??= performance.now()
        if (performance.now() - t.__shownAt > 5000) fetchCues(t)
        continue
      }
      for (const c of t.__cues) if (c.start <= now && now < c.end) lines.push(c.text)
    }
    const text = lines.join('\n')
    if (text === painted) return
    painted = text
    // Written as text, never as markup: the cue's characters are shown as they are.
    layer.replaceChildren(...(text ? text.split('\n') : []).flatMap((x, i) => { const sp = document.createElement('span'); sp.textContent = x; return i ? [document.createElement('br'), sp] : [sp] }))
  }
  const watch = new MutationObserver(() => { for (const t of el.querySelectorAll('track')) read(t) })
  watch.observe(el, { childList: true })
  for (const t of el.querySelectorAll('track')) read(t)
  el.textTracks?.addEventListener?.('change', paintCues)

  const tick = setInterval(() => { if (s.playing && !s.seeking) fire('timeupdate'); paintCues() }, 250)

  // What the native player said. Transitions become the events an element would have fired.
  const onSnap = (n) => {
    if (!s.src) return
    const was = { ...s }
    if (n.pwr !== undefined) s.lastPwr = !!n.pwr
    s.pos = Number(n.pos) || 0; s.at = performance.now()
    if (Number(n.dur) > 0) s.dur = Number(n.dur)
    s.buf = Number(n.buf) || 0
    s.st = Number(n.st) || 1
    s.playing = !!n.playing
    if (n.w && n.h) { s.w = n.w; s.h = n.h }
    if (n.err) {
      const now = Date.now()
      // A snapshot already on its way when the player was reopened still carries the old error: not a second failure.
      if (restarts.length && now - restarts[restarts.length - 1] < 1500) return
      restarts = restarts.filter((t) => now - t < RESTART_WINDOW_MS)
      if (TRANSIENT_NATIVE.test(String(n.err)) && restarts.length < MAX_RESTARTS) {
        restarts.push(now)
        const at = was.seeking ? was.seekTo : was.pos + (was.playing ? (performance.now() - was.at) / 1000 : 0)
        Object.assign(s, { pos: at, at: performance.now(), playing: false, seeking: false, st: 2, ended: false })
        el.dispatchEvent(new CustomEvent('nativerestart', { detail: { why: String(n.err).split(':')[0].slice(0, 60), at } }))
        b.load(s.src, at, s.pwr)
        if (s.pwr) fire('waiting')
        return
      }
      broken = true
      // Not "cannot decode" (3): that asks the box to convert the PICTURE, which this file does not need. A network-kind
      // error takes the player's ordinary retry, which asks /info again, and /info now answers with the playlist.
      s.err = { code: 2, message: 'native: ' + String(n.err).slice(0, 200) }
      fire('error')
      return
    }
    if (!was.metaSaid && Number.isFinite(s.dur) && s.dur > 0) { s.metaSaid = true; fire('durationchange'); fire('loadedmetadata') }
    if ((was.w !== s.w || was.h !== s.h) && s.w) fire('resize')
    if (s.st === 3 && !s.dataSaid) { s.dataSaid = true; s.ready = true; fire('loadeddata') }
    if (s.st === 3 && was.st !== 3) { fire('canplay'); fire('canplaythrough') }
    // A seek is over when the native side says so -- or when, two seconds after it was asked, the native player is plainly
    // playing: it cannot be playing with a seek still pending. Waiting on the acknowledgement alone, one that never matched
    // left the clock pinned at the seek's target (the bar at 0:00 under a show that was playing, no timeupdate at all), and
    // half a minute later the player took the episode for stuck and opened it again from the start.
    if (s.seeking && s.st === 3 && (Number(n.seekDone) >= s.seekId || (s.playing && performance.now() - s.seekAt > 2000))) { s.seeking = false; fire('seeked'); fire('timeupdate') }
    if (s.st === 2 && was.st === 3 && s.pwr) fire('waiting')
    if (s.playing && !was.playing) fire('playing')
    // Play/pause is the page's to say, and a snapshot can be older than the page's last word (it was in flight, or a listener
    // above paused the element while this one was being read). Only a change the native side itself made -- the episode
    // ended, the TV took the sound away -- is followed: a pwr that differs from the last one it reported.
    if (n.pwr !== undefined && !!n.pwr !== was.lastPwr && was.lastPwr !== undefined && !!n.pwr !== s.pwr) { s.pwr = !!n.pwr; fire(s.pwr ? 'play' : 'pause') }
    if (s.st === 4 && was.st !== 4) { s.ended = true; if (s.pwr) { s.pwr = false; fire('pause') } fire('ended') }
    if (s.buf !== was.buf) fire('progress')
    paintCues()
  }

  el.__native = true
  el.__unnative = () => {
    clearInterval(tick); watch.disconnect(); layer.remove(); el.textTracks?.removeEventListener?.('change', paintCues)
    for (const k of ['src', 'currentSrc', 'srcObject', 'currentTime', 'duration', 'paused', 'ended', 'seeking', 'readyState', 'networkState', 'videoWidth', 'videoHeight', 'error', 'buffered', 'volume', 'muted', 'fastSeek', 'requestVideoFrameCallback', 'play', 'pause', 'load', 'getAttribute', 'removeAttribute']) delete el[k]
    el.classList.remove('n-native')
    document.documentElement.classList.remove('native-video')
    try { b.stop() } catch { /* the app is going */ }
    el.__native = false
    if (current?.el === el) current = null
  }
  current = { el, onSnap }
  return true
}

/** Leaving the player: whatever the native player holds is let go, and the page is opaque again. */
export function dropNative() { current?.el.__unnative?.() }
