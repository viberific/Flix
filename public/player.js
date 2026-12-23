/* The player: one opened episode, from the Flix logo to Up next, and everything only it uses.
 * Split out of app.js, which it imports the rest of the app from (and which imports playView back for its router). The
 * two import each other, which ES modules allow: nothing here touches app.js at the top level, only inside functions that
 * run once both files have loaded. A binding of app.js that the player changes (the page's cleanup, the log's player) is
 * changed through its setter, because an imported binding cannot be assigned to. */
import { isPlaying } from '/playclock.js'
import { cueText, dropNative, makeNative, nativeAudio, nativeOk, nativeReady } from '/nativevideo.js'
import {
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
  trailerSound,
  ytApi,
  ytIdentity,
  ytSettled,
  videoTrailer,
  readyWatch,
  playHref,
  setLogPlayer,
  setCleanup,
} from '/app.js'

/* ---------- the Flix sound ---------- */
/**
 * Flix's own sound, made entirely in the browser (Web Audio) so there is no sound file to ship: two soft, rounded mallet notes rising
 * a fourth, and a warm, slightly detuned add9 pad that blooms under the second one and settles away, all through a gentle low-pass
 * and a small synthetic room reverb so nothing is bright or sharp. Played as the player opens, which happens on a tap, so the
 * browser allows it. It never throws: no audio support, or a browser that insists on a tap first, is just a silent intro.
 */
let audioCtx = null, roomIR = null

/**
 * A running AudioContext keeps an audio stream open for as long as the page lives: on a phone that is an output the system
 * keeps awake, and on the television it sits beside the Dolby track the native player passes through. So the context is
 * put to rest once the last sound it was given has died away (its room's tail included), and woken again by the next one.
 * `audioUntil` is when that last sound ends (performance.now() time); `audioHeld` counts sounds of open length (the wait's
 * ambience) still playing.
 */
let audioUntil = 0, audioHeld = 0, audioRestT = null
function restAudio() {
  clearTimeout(audioRestT)
  const wait = audioUntil - performance.now()
  if (wait > 0) { audioRestT = setTimeout(restAudio, wait + 50); return }
  if (audioHeld || !audioCtx || audioCtx.state !== 'running') return
  try { audioCtx.suspend().catch(() => {}) } catch { /* an old WebKit: left running, as it always was */ }
}
/** A sound on the context that ends `secs` from now (on the context's clock), room tail included. */
function audioUntilIn(secs) { audioUntil = Math.max(audioUntil, performance.now() + Math.max(0, secs) * 1000); restAudio() }

/**
 * The small room's impulse response: 2.4 s of decaying stereo noise. Made sample by sample it is a quarter of a million
 * random numbers and powers -- a fifth of a second on a television -- and it was made the moment the first episode opened,
 * just as the logo began its flight in. So it is made beforehand, when the page has nothing to do, at the rate nearly every
 * television and phone plays sound at; a device at another rate makes its own the first time, as before.
 */
const ROOM_S = 2.4
const roomNoise = new Map()
function roomSamples(rate) {
  let ch = roomNoise.get(rate)
  if (!ch) {
    const len = Math.floor(rate * ROOM_S)
    ch = [0, 1].map(() => { const d = new Float32Array(len); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3.2; return d })
    roomNoise.set(rate, ch)
  }
  return ch
}
try { (window.requestIdleCallback ?? ((f) => setTimeout(f, 3000)))(() => roomSamples(48000), { timeout: 10_000 }) } catch { /* made when first needed */ }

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
      const noise = roomSamples(c.sampleRate)
      roomIR = c.createBuffer(2, noise[0].length, c.sampleRate)
      noise.forEach((d, ch) => roomIR.copyToChannel(d, ch))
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
    // Timed to the logo's flight in (piArrive): the first note as it nears, the second as it lands.
    const n1 = t + 0.95, n2 = n1 + 0.3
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
    // The last oscillator stops at n2 + 4 and the room rings on for its length after that.
    audioUntilIn(n2 + 4 + ROOM_S + 0.5 - c.currentTime)
  } catch { /* silent intro */ }
}

/**
 * The wait, when it runs long: a soft, slowly breathing bed under the logo, in the same key and colour as the sting (D, add9,
 * rounded sines through a low-pass and the same small room) -- a pad that swells and settles on its own, a filter that drifts,
 * and now and then a faint high mallet note from the D pentatonic, far back in the reverb. It comes in slowly, stays quiet, and
 * goes with a fade the moment the picture starts, the player closes, or the first-download trailer brings its own sound in.
 * Off with the Flix sound (Profile). Returns stop(), and never throws.
 */
function waitAmbience() {
  let stopped = false, notes = null, holding = false
  const stop = (fade = 1.6) => {
    if (stopped) return
    stopped = true; clearTimeout(notes)
    // The context may rest once the fade, the hard stop and the room's tail are over.
    if (holding) { holding = false; audioHeld = Math.max(0, audioHeld - 1); audioUntilIn(fade + 0.2 + ROOM_S + 0.5) }
    try {
      const c = audioCtx, t = c.currentTime
      out.gain.cancelScheduledValues(t); out.gain.setValueAtTime(Math.max(0.0001, out.gain.value), t); out.gain.exponentialRampToValueAtTime(0.0001, t + fade)
    } catch { /* never started, or the ramp was refused: the hard stop below still silences it */ }
    // Always, whatever the fade did: a ramp that threw used to leave every oscillator running under the episode.
    setTimeout(() => { for (const o of oscs) { try { o.stop() } catch { /* already */ } } try { out?.disconnect() } catch { /* gone */ } }, fade * 1000 + 200)
  }
  let out = null; const oscs = []
  try {
    if (store.get('sting', true) === false) return stop
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC) return stop
    audioCtx ??= new AC()
    const c = audioCtx
    holding = true; audioHeld++ // open-ended: the context stays awake until stop()
    if (c.state === 'suspended') c.resume().catch(() => {})
    const t = c.currentTime + 0.05
    out = c.createGain(); out.gain.setValueAtTime(0.0001, t); out.gain.exponentialRampToValueAtTime(0.07, t + 5)
    const tone = c.createBiquadFilter(); tone.type = 'lowpass'; tone.frequency.value = 2400; tone.Q.value = 0.5
    out.connect(tone); tone.connect(c.destination)
    if (!roomIR) {
      const noise = roomSamples(c.sampleRate)
      roomIR = c.createBuffer(2, noise[0].length, c.sampleRate)
      noise.forEach((d, ch) => roomIR.copyToChannel(d, ch))
    }
    const verb = c.createConvolver(); verb.buffer = roomIR
    const wet = c.createGain(); wet.gain.value = 0.6; verb.connect(wet); wet.connect(out)
    // The pad: D add9 spread wide, each note a detuned pair, through a low-pass whose cutoff drifts slowly with an LFO.
    const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 0.9; lp.frequency.value = 700
    const drift = c.createOscillator(), driftAmt = c.createGain(); drift.frequency.value = 0.045; driftAmt.gain.value = 380
    drift.connect(driftAmt); driftAmt.connect(lp.frequency); drift.start(t); oscs.push(drift)
    const pad = c.createGain(); pad.gain.value = 0.5; lp.connect(pad); pad.connect(out); pad.connect(verb)
    for (const [f, lvl, rate] of [[73.42, 0.34, 0.031], [146.83, 0.3, 0.053], [220.0, 0.24, 0.041], [329.63, 0.16, 0.067], [369.99, 0.13, 0.037]]) {
      const g = c.createGain(); g.gain.value = lvl
      // Each note breathes on its own slow cycle, so the chord shifts colour rather than sitting still.
      const lfo = c.createOscillator(), amt = c.createGain(); lfo.frequency.value = rate; amt.gain.value = lvl * 0.6
      lfo.connect(amt); amt.connect(g.gain); lfo.start(t); oscs.push(lfo)
      for (const cents of [-6, 6]) {
        const o = c.createOscillator(); o.type = 'sine'; o.frequency.value = f; o.detune.value = cents
        o.connect(g); o.start(t); oscs.push(o)
      }
      g.connect(lp)
    }
    // The glints: a faint, soft mallet note now and then, mostly reverb.
    const SCALE = [587.33, 659.25, 739.99, 880.0, 987.77, 1174.66]
    // Placed on the audio clock (a timer only wakes up to queue the next one), so they keep an even, unhurried pace.
    let nextAt = t + 3
    const glint = () => {
      if (stopped) return
      const at = Math.max(nextAt, c.currentTime + 0.05), f = SCALE[Math.floor(Math.random() * SCALE.length)]
      nextAt = at + 2.6 + Math.random() * 3.4
      const g = c.createGain(); g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.05, at + 0.04); g.gain.exponentialRampToValueAtTime(0.0001, at + 3)
      g.connect(verb); const dry = c.createGain(); dry.gain.value = 0.35; g.connect(dry); dry.connect(out)
      const o = c.createOscillator(); o.type = 'sine'; o.frequency.value = f; o.connect(g); o.start(at); o.stop(at + 3.1)
      notes = setTimeout(glint, Math.max(0, (nextAt - c.currentTime - 0.5) * 1000))
    }
    notes = setTimeout(glint, 2500)
  } catch { /* silent wait */ }
  return stop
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
  if (/^Flix answered 5\d\d\b/i.test(msg)) return 'Flix took too long to answer. Try again in a moment.'
  if (/qbittorrent|download engine/i.test(msg)) return 'The download engine isn’t answering right now. Try again in a minute, or let whoever runs Flix know.'
  // Anything else that reads like a machine wrote it (Node's "fetch failed", an HTTP status, an errno, a decoder code) is
  // never shown to the family as it is: a sentence the server wrote for people is, everything else gets this one.
  if (looksTechnical(msg)) return 'Flix couldn’t start this episode. Try again in a moment.'
  return /[.!?]$/.test(msg.trim()) ? msg : msg.trim() + '.'
}

const looksTechnical = (msg) => !msg || /fetch failed|failed to fetch|\bHTTP\b|\bE[A-Z]{3,}\b|->|undefined|null\b|TypeError|SyntaxError|aborted|[A-Z]+_[A-Z_]{3,}/.test(msg) || /^[a-z]/.test(msg.trim())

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
  let delay = 0, raf = 0, lastT = -1, lastAt = 0, busy = false, shown = null, cueNow = ''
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
    const text = tr?.cues ? [...tr.cues].filter((c) => c.startTime <= f.t && c.endTime > f.t).map(cueText).join('\n') : ''
    if (text !== cueNow) { cueNow = text; cue.textContent = text; cue.hidden = !text }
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
  const stop = () => { cancelAnimationFrame(raf); raf = 0; drop(); cueNow = ''; cue.hidden = true }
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
// A television's "remove animations" setting reports reduced motion, and the opening is wanted there all the same (it is
// how the TV shows a show starting): only a phone or a computer asking for less motion gets the still logo.
const calmIntro = () => rmq.matches && !isTv

/**
 * The streaks, run as Web Animations rather than the stylesheet's piWarp. They look the same -- the same keyframes, easing,
 * lengths and delays, read from each streak's own --a/--t/--d -- but a CSS animation that loops tells the page about every
 * loop it starts, and with 56 to 140 streaks of a second or two each, that was the page working out every streak's style
 * again dozens of times a second for nothing. Web Animations loop on the graphics chip alone. Without them, piWarp runs as before.
 */
let warpAnims = []
/** An animation outlives its element: taken off the page, a looping streak went on being run by the browser, unseen, for
    good. So the streaks are cancelled wherever the opening is put away (dropIntro) and when the player closes. */
function stopWarp() { for (const a of warpAnims) try { a.cancel() } catch { /* gone */ } warpAnims = [] }
function dropIntro(x) { stopWarp(); x?.remove() }
function startWarp(intro) {
  stopWarp()
  const fx = intro?.querySelector('.pi-fx')
  if (!fx || !fx.animate) return
  const ease = 'cubic-bezier(.55,0,.9,.5)'
  for (const el of fx.children) {
    const st = el.style, a = st.getPropertyValue('--a').trim()
    const dur = parseFloat(st.getPropertyValue('--t')) * 1000, delay = parseFloat(st.getPropertyValue('--d')) * 1000
    if (!a || !(dur > 0)) continue
    try {
      warpAnims.push(el.animate([
        { offset: 0, opacity: 0, transform: `rotate(${a}) translateX(4vmin) scaleX(.05)`, easing: ease },
        { offset: 0.15, opacity: 1, easing: ease },
        { offset: 1, opacity: 0, transform: `rotate(${a}) translateX(75vmax) scaleX(1)` },
      ], { duration: dur, delay: delay || 0, iterations: Infinity }))
      st.animation = 'none'
    } catch { /* piWarp, from the stylesheet, carries on */ }
  }
}

function warpIntro() {
  if (calmIntro()) return `<div class="p-intro still" id="pintro" aria-hidden="true"><i class="pi-glow"></i><span class="pi-logo">${I.logo.replace(/fxl-/g, 'fxi-')}<i class="sweep"></i></span></div>`
  const warm = ['rgba(255,61,113,.9)', 'rgba(255,107,74,.9)', 'rgba(255,150,90,.85)', 'rgba(255,90,140,.85)', 'rgba(255,220,200,.9)']
  const n = isTv ? 56 : 140
  let fx = ''
  for (let i = 0; i < n; i++) {
    const t = 1 + Math.random() * 1.2, first = i < n / 2
    fx += `<i style="--a:${(Math.random() * 360).toFixed(1)}deg;--h:${(1.5 + Math.random() * 4.5).toFixed(1)}px;--w:${(14 + Math.random() * 34).toFixed(1)}vmax;--c:${warm[i % warm.length]};--t:${t.toFixed(2)}s;--d:${(first ? .45 + Math.random() * .25 : .45 + Math.random() * t).toFixed(2)}s"></i>`
  }
  return `<div class="p-intro" id="pintro" aria-hidden="true"><i class="pi-glow"></i><div class="pi-fx">${fx}</div><i class="pi-flash"></i><i class="pi-win"></i><span class="pi-logo">${I.logo.replace(/fxl-/g, 'fxi-')}<i class="sweep"></i></span></div>`
}

/**
 * hls.js (about 150 KB compressed, 620 KB to parse), loaded the first time a player opens rather than on every page: Home,
 * Discover and the show pages never use it, and it held up the app's start on every open. Never rejects -- a copy that
 * does not arrive leaves window.Hls unset, which the player already handles by playing the stream natively. One that
 * failed is asked for again by the next player, not remembered as missing.
 */
let hlsLoading = null
function loadHls() {
  if (window.Hls) return Promise.resolve()
  return (hlsLoading ??= new Promise((done) => {
    const s = document.createElement('script')
    s.src = '/vendor/hls.min.js'
    s.onload = () => done()
    s.onerror = () => { s.remove(); hlsLoading = null; done() }
    document.head.appendChild(s)
  }))
}

export function playView(seriesId, season, label) {
  loadHls() // starts now, alongside the episode's own lookups, so it has usually arrived before a source needs it
  label = decodeURIComponent(label)
  return () => {
    app.innerHTML = `<div class="player" id="pl">
      <div class="p-top"><button class="icon-btn" id="pback" aria-label="Back">${I.back}</button>
        <span class="p-mark" aria-hidden="true">${I.logo}</span><span class="p-rate" id="prate" hidden></span>
        ${isCar ? '' : `<div class="p-title"><b id="pt">${esc(epName(label))}</b><span id="pe"></span></div>`}<span class="sp"></span>
        <button class="icon-btn p-report" id="rep" aria-label="Something’s wrong with this" title="Something’s wrong? Try another source" hidden>${ICON.flag}</button>
        <span class="chip" id="q" style="color:#fff;border-color:rgba(255,255,255,.3)" hidden></span></div>
      <div id="vw"></div>
        <button class="p-skip" id="pskip" hidden>Skip intro ${I.next}</button>
        <div class="p-resume p-still" id="pstill" hidden><span id="pstt"></span><div class="actions"><button class="btn primary" id="pstg">${I.play} Continue</button><button class="btn" id="pstn">Stop</button></div></div>
        <div class="p-resume p-ask" id="pask" hidden><span id="pakt"></span><div class="actions"><button class="btn primary" id="paky">Always skip</button><button class="btn" id="pakn">Not now</button></div></div>
        <div class="p-info" id="pinfo" hidden><span class="p-info-show" id="pis"></span><div class="p-info-h"><b id="pit"></b><span class="p-info-rate" id="pir" hidden></span></div><p class="p-info-m" id="pim" hidden></p><p class="p-info-o" id="pio" hidden></p><div class="p-info-c" id="pic" hidden></div></div>
        <div class="p-spin" id="pspin" hidden aria-hidden="true"><i class="ring"></i></div>
        <div class="p-ctl" id="pctl">
          ${isCar ? `<div class="p-title"><b id="pt">${esc(epName(label))}</b><span id="pe"></span></div>` : ''}
          ${isCar ? '<div class="p-sync" id="psync"><span>Sound delay</span><button class="p-btn" id="psyncm" aria-label="Show the picture sooner">−</button><b id="psyncv"></b><button class="p-btn" id="psyncp" aria-label="Hold the picture back longer">+</button></div>' : ''}
          <div class="p-seek" id="pseek" role="slider" tabindex="0" aria-label="Seek" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="p-tip" id="ptip" hidden><i class="p-tipshot" id="ptipimg" aria-hidden="true"></i><b id="ptipt">0:00</b></div><div class="p-rail"><i class="p-have" id="phave"></i><i class="p-buf" id="pbuf"></i><i class="p-fill" id="pprog"></i><i class="p-dot" id="pdot"></i></div></div>
          <div class="p-row"><div class="p-l"><span class="p-time" id="ptime">0:00</span><span class="p-ends" id="pends"></span></div>
            <div class="p-c"><button class="p-btn" id="pbw" aria-label="Back 10 seconds">${ICON.back10}</button><button class="p-btn big" id="ppp" aria-label="Play">${ICON.play}</button><button class="p-btn" id="pfw" aria-label="Forward 10 seconds">${ICON.fwd10}</button></div>
            <div class="p-r"><span class="p-time" id="pdur">0:00</span>
              <div class="p-menu"><button class="p-btn" id="aud" aria-label="Audio language" aria-haspopup="true" hidden>${ICON.audio}</button></div>
              <div class="p-menu"><button class="p-btn cc" id="pq" aria-label="Quality" aria-haspopup="true" hidden></button></div>
              <div class="p-sub"><button class="p-btn sub" id="psubm" aria-label="Subtitles a quarter of a second earlier" hidden>−</button><div class="p-menu"><button class="p-btn cc" id="pcc" aria-label="Subtitles" aria-pressed="false" hidden>CC</button><b class="p-subv" id="psubv" hidden aria-live="polite"></b></div><button class="p-btn sub" id="psubp" aria-label="Subtitles a quarter of a second later" hidden>+</button></div>
              <button class="p-btn" id="pfull" aria-label="Fill the screen">${ICON.fill}</button></div></div>
        </div>
      <div class="p-wait intro" id="wait">${warpIntro()}<div class="p-art" id="part" aria-hidden="true"></div><div class="mark" aria-hidden="true"><i class="aura"></i><i class="ripple"></i><i class="ripple r2"></i><i class="mark-win"></i><span class="mark-lift">${I.logo.replace(/fxl-/g, 'fxp-')}<i class="sweep"></i></span></div><div class="p-under"><div class="p-frame" id="pframe" aria-hidden="true"></div><div class="p-title" id="ptitle"><b id="ptb"></b><span id="pts"></span></div><div id="msg" role="status"></div><div class="p-why" id="psub" hidden></div><div class="p-now" id="pnow" hidden><div class="p-bar" id="pbar"><i id="pfill"></i></div><div class="p-eta"><span id="peta"></span><button class="p-more" id="pmore" type="button" aria-expanded="false" hidden>Details</button></div><div class="p-stats" id="pstats" hidden></div></div><div class="p-extra"><div class="p-glass" id="pwhile" hidden><b id="pwt"></b><p id="pwo"></p><div class="p-hint" id="phint" aria-hidden="true"></div></div><div class="p-mslot" id="pmslot"></div></div><button class="btn" id="cnc" hidden>Cancel</button></div></div></div>`
    startWarp($('#pintro'))
    flixSting()
    // A wait past the sting and the logo gets the soft ambience (see waitAmbience); a quick start never hears it.
    let ambStop = null
    // Never once the picture is moving, however it got going (a WebView that skips 'playing' starts it with `started` unset).
    const ambT = setTimeout(() => { if (alive && !started && !$('.pf-tr.on') && !(v && isPlaying(v)) && !$('#wait')?.classList.contains('gone')) ambStop = waitAmbience() }, 6000)
    const ambEnd = (fade) => { clearTimeout(ambT); ambStop?.(fade); ambStop = null }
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
    setLogPlayer({ pid, state: () => ({
      series: +seriesId, season, label, torrent: play?.torrentId ?? null, file: play?.fileIndex ?? null, mode: info?.mode ?? null, family: sourceFamily(),
      quality: info?.quality ?? null, convert: convertPic, t: v ? Math.round(v.currentTime * 10) / 10 : null, dur: v && Number.isFinite(v.duration) ? Math.round(v.duration) : null,
      rs: v?.readyState ?? null, ns: v?.networkState ?? null, paused: v ? v.paused : null, ahead: v ? bufAhead() : null, started, holding, userPaused,
      sinceOpenMs: Date.now() - openedAt, hidden: document.hidden,
    }) })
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
      const x = $('#pintro', pl), w = $('#wait', pl)
      if (!x || x.classList.contains('off')) return
      // Still flying in: it lands first, then goes on to the wait screen (a morph from mid-flight would measure it wrong).
      const landing = 1700 - (Date.now() - introAt)
      if (!now && landing > 0 && !calmIntro()) { setTimeout(() => { if (alive) introOff() }, landing); return }
      x.classList.add('off')
      const done = () => { w?.classList.remove('intro', 'handing'); dropIntro(x) }
      const lg = $('.pi-logo', x), mk = w && [...w.children].find((c) => c.classList.contains('mark'))
      if (now || !lg || !mk || calmIntro()) { if (now) done(); else { w?.classList.remove('intro'); setTimeout(() => dropIntro(x), 650) } return }
      // One continuous move: the logo is frozen exactly as it is drawn now (its arrival's transform and its drift's scale
      // both kept -- dropping the animation alone snapped it back to its resting size), the rays and the glow fade from
      // where they are, and the screen under it is uncovered as the black clears, so it comes in while the logo glides up
      // into its place; only then does the screen's own logo take over, in the same spot.
      const cs = getComputedStyle(lg), sc0 = parseFloat(cs.scale) || 1
      lg.style.scale = String(sc0); lg.style.transform = cs.transform === 'none' ? 'none' : cs.transform; lg.style.opacity = '1'; lg.style.animation = 'none'
      // A television drops the streaks quickly and then stops drawing them at all: forty moving streaks fading under the
      // logo for the whole glide was most of what made it stutter there.
      for (const el of x.querySelectorAll('.pi-glow, .pi-fx, .pi-flash')) {
        try {
          const a = el.animate([{ opacity: getComputedStyle(el).opacity }, { opacity: 0 }], { duration: isTv ? 250 : 600, easing: 'ease-out', fill: 'forwards' })
          if (isTv) a.onfinish = () => { el.style.display = 'none' }
        } catch { el.style.opacity = '0' }
      }
      // A television stops the streaks where they are for the glide (the stylesheet's .morph rule does it for piWarp).
      if (isTv) for (const el of x.querySelector('.pi-fx')?.children ?? []) for (const a of el.getAnimations?.() ?? []) try { a.pause() } catch { /* fine */ }
      w.classList.add('handing'); w.classList.remove('intro'); x.classList.add('morph')
      requestAnimationFrame(() => {
        if (!x.isConnected) return
        const a = lg.getBoundingClientRect(), b = mk.getBoundingClientRect(), base = lg.offsetWidth
        if (!a.width || !b.width || !base) { w.classList.remove('handing'); done(); return }
        const dx = b.left + b.width / 2 - (a.left + a.width / 2), dy = b.top + b.height / 2 - (a.top + a.height / 2)
        requestAnimationFrame(() => { lg.style.transform = `translate(${dx / sc0}px, ${dy / sc0}px) scale(${b.width / (base * sc0)})` })
        setTimeout(() => {
          if (!x.isConnected) return
          mk.classList.add('from-intro'); w.classList.remove('handing')
          x.classList.add('landed'); setTimeout(() => dropIntro(x), 400)
        }, 1000)
      })
    }
    // An episode already on the box keeps the opening (the logo and its rays) until the picture starts, however long that
    // takes: the download screen is only for an episode that is really being fetched (see begin and showWaiting). An error
    // still drops the opening for its message (fail).
    let frameTr = null // stops the first download's trailer (startWhileYouWait)
    // How long the way out takes: the rays go, the logo clears to a window onto the show and that window flies at the
    // camera until the black is gone (piWindow / markWindow in style.css). The layer is only put away after it.
    const EXIT_MS = 2000
    let goneAt = 0
    // Whether this episode has had its way in (the logo's zoom into the show). The first reveal always gets it: the checks
    // that see a picture already moving (a WebView that ignored the hold's pause, a 'playing' that came before the clock
    // did) used to settle the layer at once, so now and then the show simply appeared with no zoom. Only a reveal after
    // that (the wait screen put back up by a stall) is settled on the spot.
    let zoomed = false
    function revealWait(settled = false) {
      const layer = $('#wait')
      if (!zoomed && $('#pintro, #wait > .mark')) settled = false
      zoomed = true
      // Already on its way out: a 'playing' or the watchdog asking again must not cut the window's flight short (they used
      // to settle the layer at once, the moment the show started after the hold). It is settled by the clock when done.
      if (layer.classList.contains('gone') && !layer.classList.contains('settled') && Date.now() - goneAt < EXIT_MS) return
      ambEnd() // the wait is over, and its sound goes with it: fading out as the logo flies at the camera
      slowIntro(1) // the streaks back to full speed for the flight
      frameTr?.(settled || isTv)
      // The opening fades with the layer and is then gone for good: a stall later brings back the wait screen, not the show.
      goneAt = Date.now()
      // This player's own opening, and only while it is open: a closing player's timer used to reach the NEXT episode's
      // opening (introOff searched the whole page) and tore its animation down as it began.
      setTimeout(() => { if (alive && layer.isConnected && layer.classList.contains('gone')) introOff(true) }, EXIT_MS)
      // Where the logo drops to: the middle of the screen, at about the size the opening showed it.
      // Measured from where the logo rests in the layout (offsetTop), not from its drawn box: a large screen draws it a
      // little bigger while it waits, and that box put the landing below the middle.
      const mk = [...layer.children].find((c) => c.classList.contains('mark')), W = layer.clientWidth, H = layer.clientHeight
      if (mk?.offsetWidth && mk.offsetParent === layer) {
        mk.style.setProperty('--drop', Math.round(H / 2 - (mk.offsetTop + mk.offsetHeight / 2)) + 'px')
        mk.style.setProperty('--grow', (Math.min(240, Math.max(120, Math.min(W, H) * .19)) / mk.offsetWidth).toFixed(2))
      }
      // The opening's logo never stops: it drifts on toward the viewer (piDrift, the separate scale property). Leaving
      // swaps its animation for the way out, which would drop the drift and snap it back, so the size it has drifted to
      // is kept, and the window it clears to takes the same size, before the way out begins from there.
      const ix = $('#pintro'), ilg = ix && $('.pi-logo', ix)
      if (ilg && !layer.classList.contains('gone')) { const sc = getComputedStyle(ilg).scale; ilg.style.scale = sc; const iw = $('.pi-win', ix); if (iw) iw.style.scale = sc; $('.pi-fx', ix)?.style.setProperty('--sc', sc === 'none' ? '1' : sc) }
      layer.classList.add('gone')
      // A television gets the same way out as everything else (the logo clears to a window that flies at the camera): it
      // had been cut to a plain half-second fade to spare the decoder's first second, and the opening was missed.
      if (settled) layer.classList.add('settled')
      else if (!mk) layer.classList.add('settled')
      pl.classList.add('live') // the logo leaves the top bar with the wait screen
      // The fade-out hands the layer over to `visibility: hidden` by a delayed transition, and a TV's WebView sometimes never
      // finishes one -- the mark and the black were left up over the picture. So the layer is settled by the clock as well.
      setTimeout(() => { if (alive && layer.classList.contains('gone')) layer.classList.add('settled') }, EXIT_MS)
    }
    /**
     * The opening slows as the wait goes on: past the first four seconds the streaks of light ease down to about a third of
     * their speed over the next sixteen, so an episode that takes a while to open holds on a calm logo instead of the
     * download screen, and the way out (revealWait) is the zoom into the show. Back to full speed as it flies.
     */
    let introRate = 1
    function slowIntro(force) {
      const x = $('#pintro')
      if (!x || calmIntro()) return
      const gone = $('#wait')?.classList.contains('gone'), waited = Date.now() - introAt
      const rate = force ?? (gone ? 1 : waited < 4000 ? 1 : Math.max(0.35, 1 - (waited - 4000) / 16000 * 0.65))
      if (Math.abs(rate - introRate) < 0.02) return
      introRate = rate
      try { for (const a of x.querySelector('.pi-fx')?.getAnimations({ subtree: true }) ?? []) a.updatePlaybackRate ? a.updatePlaybackRate(rate) : (a.playbackRate = rate) } catch { /* no Web Animations */ }
    }
    function restoreWait() {
      $('#wait').classList.remove('gone', 'settled', 'tvfade')
      pl.classList.remove('live')
    }
    // The last line of defence for the logo: whatever path put the wait screen back up (a stall, a swapped source, a missed
    // `playing` event), a picture that is plainly moving takes it down. Cheap -- one read of the clock a second.
    const liveWatch = setInterval(() => {
      if (!alive || !pl.isConnected) { clearInterval(liveWatch); return }
      // The ambience is only for the wait: an episode under way silences it, by whatever path it started.
      if (ambStop && (started || (v && isPlaying(v)))) ambEnd()
      slowIntro()
      const layer = $('#wait')
      if (!layer || !v || layer.classList.contains('settled')) return
      // Already on its way out: let the window finish its flight (revealWait settles the layer when it has).
      if (layer.classList.contains('gone') && Date.now() - goneAt < EXIT_MS + 500) return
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
      idleArt = artSlideshow(likelyFirst(home), { manual: true, parent: pl })
      if (run === artRun) idleArt?.start()
    }
    // The idle timer is for the show being stopped, not merely untouched: the artwork only belongs up while nothing is
    // playing (paused). The old check asked the opposite -- "is it
    // playing?" -- so the artwork slid over a show that was playing and had simply not been touched for three seconds.
    // `started` keeps it away during the loading screen, and paint() (which wakes while paused) keeps re-arming this
    // timer for as long as the show is stopped, so the artwork still arrives on a paused show left alone.
    const wake = () => { pl.classList.remove('idle'); artRun++; idleArt?.hide(); clearTimeout(idleT); idleT = setTimeout(() => { if (v && v.paused) { pl.classList.add('idle'); startIdleArt() } }, 60000); armQuiet() }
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
    const hideBar = () => { dropFocus(); pl.classList.add('p-quiet'); cueFocus() }
    /** Skip intro and Up next are only on screen while the bar is away (style.css): the picture, and one thing to press. As
        the bar goes, the one that is up takes the focus on a television, so OK alone presses it (elsewhere Play now does
        when nothing else has it; Skip intro does not, or the space bar would skip rather than pause). Up next comes first: the credits are after the intro. */
    function cueFocus() {
      if (!pl.classList.contains('p-quiet') || menuOpen()) return
      const nn = upNextBox && !upNextBox.classList.contains('out') ? upNextBox.querySelector('#nn') : null
      const sk = $('#pskip'), to = nn || (sk && !sk.hidden && !sk.classList.contains('out') ? sk : null)
      if (!to || to.contains(document.activeElement) || upNextBox?.contains(document.activeElement)) return
      const a = document.activeElement
      if (isTv || (to === nn && (!a || a === document.body || a === pl))) to.focus({ preventScroll: true })
    }
    const showBar = () => { const was = pl.classList.contains('p-quiet'); pl.classList.remove('p-quiet'); if (was) syncBar() }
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
    // A tap on Skip intro or Up next is a press of it, and must not bring the bar back (which takes the button away) first.
    const onCue = (e) => !!e.target.closest?.('#pskip, .p-next')
    pl.addEventListener('pointerdown', (e) => quietTouch(!e.target.closest?.('#vw') && !onCue(e)))
    pl.addEventListener('touchstart', (e) => quietTouch(!e.target.closest?.('#vw') && !onCue(e)), { passive: true })
    // A press on Skip intro or Up next while the bar is away is a press of that button, and the bar stays away. Left and
    // right walk Up next's two buttons. Any other arrow brings the bar back -- that is all it does -- and on a television puts
    // the highlight on play/pause, since the button it was on goes with the bar's return.
    const onQuietKey = (e) => {
      const cue = pl.classList.contains('p-quiet') && e.target?.closest?.('#pskip, .p-next')
      if (cue) {
        const k = e.key
        if (k === 'Enter' || k === ' ' || k === 'Select' || e.keyCode === 23) return
        if (cue.classList.contains('p-next') && (k === 'ArrowLeft' || k === 'ArrowRight')) return
        if (/^Arrow/.test(k)) {
          e.preventDefault(); e.stopPropagation()
          quietTouch(); wake()
          if (isTv) ($('#ppp') || pl).focus?.({ preventScroll: true }); else e.target.blur()
          return
        }
      }
      quietTouch()
    }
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
    const waitBtns = () => [...pl.querySelectorAll('#wait a[href], #wait button:not(.pm-arrow)')].filter((x) => !x.closest('[hidden]') && x.offsetParent !== null && getComputedStyle(x).visibility !== 'hidden')
    const topBtns = () => [...pl.querySelectorAll('.p-top a, .p-top button')].filter((x) => !x.closest('[hidden]') && !x.closest('.menu'))
    const key = (e) => {
      if (/INPUT|SELECT|TEXTAREA/.test(e.target.tagName) || document.querySelector('.pin-modal')) return
      const k = e.key
      // On the black screen the arrows walk its buttons instead of seeking a picture that is not there: on the failure card
      // Right went 10 seconds forward instead of reaching Back. Up from the first one reaches the top bar.
      // On "watch this while you wait", Left and Right turn its carousel; Up and Down walk on as below.
      if ((k === 'ArrowLeft' || k === 'ArrowRight') && e.target.closest?.('#pmean.many') && meanStep) {
        e.preventDefault(); meanStep(k === 'ArrowRight' ? 1 : -1); wake(); return
      }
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
      const inBar = e.target.closest?.('#pctl .p-btn') && !e.target.closest('.menu')
      if (inBar && (k === 'ArrowLeft' || k === 'ArrowRight')) {
        e.preventDefault()
        const b = [...pl.querySelectorAll('#pctl .p-btn')].filter((x) => !x.hidden && !x.disabled && !x.closest('.menu') && !x.closest('[hidden]'))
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
    /**
     * The element, as a source of the episode's length -- or null while its length is only the part of a playlist made so
     * far. A copy of a file still downloading is cut as it arrives (/info says it is not seekable), and hls.js gives the
     * element the length of what is listed so far: catching up with that edge read as the end of the episode, so Up next
     * counted down mid-episode and a progress write called it finished. hls.js says when the list is closed (LEVEL_LOADED,
     * see attach), and from then on the element's length is the episode's.
     */
    let listLive = null
    const durEl = () => (info?.mode === 'hls' && (listLive ?? !info.seekable) ? null : v)
    // The viewer moved the picture on purpose: from there on its position is theirs, resume point or not (see report()).
    // A time, not a flag that stays up for the episode: compared with when the current source was attached (attachAt), it
    // says whether the viewer has moved THIS source. A sticky flag made every later reload -- the TV's seek guard, the
    // error retry, a revive -- skip its jump back to the held position and open at 0:00, and then write that 0:00.
    let userSeekAt = 0, attachAt = 0
    const seekedHere = () => userSeekAt > attachAt
    const setT = (t) => {
      t = Math.max(0, Math.min(totalT() || 1e9, t))
      userSeekAt = performance.now()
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
      // Nobody can see the bar while it is away (p-quiet), so its clock and progress are left as they are until it comes
      // back (showBar brings them up to date): rewriting them twice a second repainted the screen under a playing episode
      // for the whole of it, which on a television is time taken from the picture. In the car the bar stays up, and an
      // open menu or the remote's highlight in it keeps it up too.
      const ctl = $('#pctl')
      if (pl.classList.contains('p-quiet') && !isCar && ctl && !ctl.matches(':focus-within') && !ctl.querySelector('.menu:not(.out)')) return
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
    // Seeking is not pausing: while the viewer drags the bar, skips, or the picture is finding its new place (and for two
    // seconds after the last of it), the card stays down even if the picture is paused under it, and comes back after.
    let seekAt = 0, seekFillT = 0
    function markSeek() {
      seekAt = Date.now(); fillPause()
      clearTimeout(seekFillT); seekFillT = setTimeout(() => { if (alive) fillPause() }, 2100)
    }
    function fillPause() {
      const card = $('#pinfo')
      if (!card) return
      const paused = (!v || v.paused) && !holding
      const seekingNow = Date.now() - seekAt < 2000 || pendingT != null || !!v?.seeking || !!$('#pseek')?.classList.contains('on')
      const show = paused && started && !seekingNow
      card.hidden = !show
      // While this card is up it says what is playing, so the top bar's own title steps aside rather than say it twice.
      pl.classList.toggle('pinfo-up', show)
      if (!show) return
      const s = meta?.series
      const showName = play?.seriesName || s?.name || ''
      const head = play?.episodeTitle ? `${epName(play.title)} · ${play.episodeTitle}` : (play?.title ? epName(play.title) : showName)
      if ($('#pit').textContent !== head) $('#pit').textContent = head
      const sn = head === showName ? '' : showName
      $('#pis').textContent = sn; $('#pis').hidden = !sn
      const rate = s?.rating && s.rating !== 'Unrated' ? s.rating : ''
      const r = $('#pir'); r.hidden = !rate; r.textContent = rate
      const ep = meta?.episodes?.find((e) => e.label === play?.title && e.season === (season === 'x' ? null : +season))
      const desc = ep?.overview || s?.overview || ''
      $('#pio').textContent = desc; $('#pio').hidden = !desc
      // Score, year and genres, then how long is left. When it would end is on the bar right under this, so not said twice.
      const left = totalT() - nowT()
      const bits = [Number(s?.score) ? `★ ${Number(s.score).toFixed(1)}` : '', s?.year || '', (s?.genres ?? []).slice(0, 3).join(' · '),
        left > 30 ? `${Math.round(left / 60)} min left` : ''].filter(Boolean)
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
      const onMove = (e) => { dragT = at(e); showTip(dragT); paintDrag(); if (bar.classList.contains('on')) { markSeek(); liveSeek(dragT) } }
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
        markSeek()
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
    }
    addEventListener('keydown', key)
    // The Android app's media session (MainActivity): Google Assistant ("pause", "skip forward 30 seconds", "next
    // episode"), the Google TV remote's media keys when the page is not in front, and the system's own media controls all
    // arrive here, and do what the same press on the remote would. The state goes back the other way (mediaTell), so the
    // Assistant and the system know what is playing, where it is, and whether it is paused.
    const onMedia = (cmd, arg) => {
      if (!alive) return false
      wake()
      if (cmd === 'stop') { leavePlayer(); return true }
      if (cmd === 'next') { if (play?.next) location.replace(`#/play/${seriesId}/${play.next.season ?? 'x'}/${encodeURIComponent(play.next.label)}`); return true }
      if (!v) return cmd === 'play' || cmd === 'pause' || cmd === 'toggle'
      if (cmd === 'play') userPlay().catch(() => {})
      else if (cmd === 'pause') userPause()
      else if (cmd === 'toggle') v.paused ? userPlay().catch(() => {}) : userPause()
      else if (cmd === 'seek') { markSeek(); setT(Number(arg) || 0) }
      else if (cmd === 'by') { markSeek(); setT(nowT() + (Number(arg) || 0)) }
      else if (cmd === 'ff') nudge(10)
      else if (cmd === 'rw') nudge(-10)
      else if (cmd === 'prev') { markSeek(); setT(0) }
      else return false
      mediaTell(true)
      return true
    }
    window.__flixMedia = onMedia
    let toldMedia = ''
    const mediaTell = (now = false) => {
      const fm = window.FlixMedia
      if (!fm?.state || !alive) return
      const st = !v ? 'loading' : v.paused ? 'paused' : v.readyState < 3 || v.seeking ? 'buffering' : 'playing'
      const o = { state: st, pos: Math.round(nowT() * 1000), dur: Math.round(totalT() * 1000), title: play?.seriesName || '',
        subtitle: play ? epName(label) + (play.episodeTitle ? ' · ' + play.episodeTitle : '') : '', next: !!play?.next }
      // Sent when something changed other than the clock moving on as it should (the session works the position out
      // from the time it was told, while playing).
      const key = JSON.stringify({ ...o, pos: st === 'playing' ? Math.round((o.pos - Date.now()) / 2000) : Math.round(o.pos / 1000) })
      if (!now && key === toldMedia) return
      toldMedia = key
      try { fm.state(JSON.stringify(o)) } catch { /* the app went away */ }
    }
    const mediaT = setInterval(mediaTell, 1000)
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
    /**
     * The app went to the background (Home, another app, the screen off, Back out of Flix): the episode stops there. Page
     * code keeps running behind the app -- a stall retry, the intro hold ending, a reopen after the television took its
     * decoder back -- and each of those called play() again, so the sound came back with no picture and nothing on screen
     * to stop it. Paused as the viewer's own pause, so none of them starts it again; back in the app, the viewer presses
     * play. An episode still loading when the app went away starts by itself once the app is back, as it would have.
     * Not in the car, which pauses the page itself while the car moves and is not "hidden" when the phone's screen is.
     */
    let awayWhileLoading = false
    const away = () => {
      if (!alive || !v || isCar) return
      if (!started) awayWhileLoading = true
      if (userPaused && v.paused) return
      userPaused = true; v.autoplay = false
      try { v.pause() } catch { /* already gone */ }
      clog('awaypause', {}, { started })
    }
    const back = () => {
      if (!awayWhileLoading) return
      awayWhileLoading = false
      if (alive && v && !started && userPaused) userPlay().catch(() => {})
    }
    window.__flixAway = away
    const onVisible = () => { if (document.hidden) { away(); if (v && play && canReport()) report(); return lostFull() }; back(); if (!document.fullscreenElement) { landscape = false; goLandscape() } revive() }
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
    setCleanup(() => {
      clog('close', {}, { why: closeWhy, watchedSec: startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0 })
      if (logPlayer?.pid === pid) setLogPlayer(null)
      // Where the viewer stopped, written now rather than at the next ten-second tick that will never come. Left in the
      // credits, the episode is finished, and the show moves on to the next one.
      if (v && play && canReport()) report(creditAt != null && v.currentTime >= creditAt)
      // Left while its file was still arriving: the download carries on, and the viewer is told wherever they are when it is ready.
      if (fetching && !started && play?.torrentId != null && play.fileIndex != null) readyWatch({ torrentId: play.torrentId, fileIndex: play.fileIndex, seriesId: +seriesId, season: play.season ?? (season === 'x' ? null : +season), label: play.title ?? label, series: play.seriesName ?? '' })
      alive = false; ambEnd(0.4); clearInterval(mediaT); if (window.__flixMedia === onMedia) { window.__flixMedia = null; try { window.FlixMedia?.end?.() } catch { /* gone */ } } removeEventListener('visibilitychange', onVisible); document.removeEventListener('fullscreenchange', lostFull); if (play && info?.mode === 'hls') fetch(`/api/stream/${play.torrentId}/${play.fileIndex}/stop`, { method: 'POST', keepalive: true }).catch(() => {}); clearTimeout(timer); clearTimeout(haveT); clearInterval(cdT); clearTimeout(subT); clearTimeout(idleT); clearTimeout(seekFillT); clearInterval(quietT); clearTimeout(holdT); clearTimeout(stuckT); stopDrift(); frameTr?.(true); idleArt?.stop(); hls?.destroy(); hls = null; releaseVideo(v); dropNative(); removeEventListener('keydown', key); document.removeEventListener('keydown', onQuietKey, true); top.hidden = !me; try { screen.orientation?.unlock?.() } catch { /* unsupported */ } if (document.fullscreenElement) document.exitFullscreen?.()
      carPic?.stop(); if (isCar) try { window.FlixCar?.immersive(false) } catch { /* an older app */ }
      stopWarp()
      if (window.__flixBack === onBack) window.__flixBack = pageBack
      if (window.__flixAway === away) window.__flixAway = null
    })
    /** Android's Back button (see MainActivity): an open list closes first; otherwise Back leaves for the show's page. */
    const onBack = () => {
      // A box over the player ("Whoa there, tiger!", a confirmation) closes first, as everywhere else: Back used to leave the
      // player underneath it, and the box stayed up over whatever came next with nothing behind it to answer.
      const box = document.querySelector('.pin-modal')
      if (box) { box.querySelector('#pc')?.click(); return true }
      const open = pl.querySelector('.p-menu .menu:not(.out)')
      if (open) { closePlayerMenu(open, open.parentElement.querySelector('button')); return true }
      leavePlayer()
      return true
    }
    window.__flixBack = onBack

    /** The error screen. `status` is the server's HTTP status when there was one: a 404 cannot be cured by trying again. */
    function fail(msg, status = 0) {
      if (!alive) return
      // The screen a viewer sees, with everything the player knew: until now this left only the generic sentence behind.
      clog('fail', {}, { message: String(msg).slice(0, 300), said: friendly(msg, haveFrac >= 1).slice(0, 200), fileRetry, convertPic, tries, recoveries, coldTries, mediaError: v?.error?.code ?? null, mediaMessage: String(v?.error?.message ?? '').slice(0, 200), haveFrac: Math.round(haveFrac * 100) / 100 })
      api('/api/report', { torrentId: play?.torrentId, seriesId: +seriesId, label, kind: 'auto', message: msg }).catch(() => {})
      clearTimeout(timer); clearTimeout(subT); hls?.destroy(); hls = null; ambEnd()
      // The error screen is the end of this play: the picture and its sound stop under it (a direct play went on playing
      // behind "Flix couldn't open this episode"), the status loops and the drift sampling stop, and an Up next countdown
      // that was running can no longer carry the viewer on to the next episode.
      clearTimeout(haveT); haveT = null; clearTimeout(stuckT); clearTimeout(holdT); stopDrift()
      upNextMuted = true; clearInterval(cdT); upNextCancel?.(); $('.p-next', pl)?.remove()
      if (v) { if (alive && play && canReport()) report(); v.onpause = null; releaseVideo(v) }
      paintArt()
      $('.mark')?.remove(); introOff(true); frameTr?.(true); $('#wait')?.classList.remove('first'); restoreWait(); $('#pmean')?.remove(); clearInterval(tipT); if ($('#pwhile')) $('#pwhile').hidden = true; if ($('#psub')) $('#psub').hidden = true
      const said = friendly(msg, haveFrac >= 1)
      $('#msg').innerHTML = `<div style="max-width:34ch;line-height:1.5">${esc(said)}</div>${me?.is_admin && said.replace(/\.$/, '') !== String(msg).trim().replace(/\.$/, '') && !/^Something went wrong playing this\.( Go back and try again\.)?$/i.test(msg) ? `<div class="dim" style="font-size:12px;margin-top:8px;color:rgba(255,255,255,.55)">${esc(msg)}</div>` : ''}
        <div style="display:flex;gap:10px;justify-content:center;margin-top:18px">${status === 404 ? '' : '<button class="btn primary" id="again">Try again</button>'}<button class="btn${status === 404 ? ' primary' : ''}" id="fback">Back</button></div>`
      // The screen has its own Back beside Try again; the corner arrow above it was a second one saying the same thing.
      $('#pback')?.setAttribute('hidden', '')
      const again = $('#again')
      if (again) again.onclick = () => { $('#pback')?.removeAttribute('hidden'); route() }
      $('#fback').onclick = leavePlayer
      ;(again ?? $('#fback')).focus({ preventScroll: true })
    }

    const sendReport = (kind, message) => api('/api/report', { torrentId: play?.torrentId, seriesId: +seriesId, label, kind, message }).catch(() => {})

    /** Drop a source that is not delivering and ask for the next-best one, without the viewer noticing more than a longer wait. */
    function switchSource(why = 'No data arrived, so another source was tried', auto = false) {
      sendReport('auto', why)
      report()
      // Where the viewer is, carried to the new copy: the server's saved position can be ten seconds old, or not there yet.
      const carry = heldPos()
      const wasPlaying = started
      avoid.push(play.torrentId); tries++; started = false
      if (auto) autoSwitches++
      dataSeen = null
      // Answers the old copy's start-up is still waiting for must not land on the new one (see begin and loadInfo).
      infoSeq++
      // The old source's intro hold must not fire on the new one: it took the wait screen down while the new file was still
      // being fetched, and left `holding` set for a picture that had never been held.
      clearTimeout(holdT); holding = false
      // A new copy has to play to show its first frame and take the wait screen down; a pause from the old one does not carry.
      userPaused = false
      clearTimeout(timer); clearTimeout(subT); clearTimeout(haveT); haveT = null; clearTimeout(stuckT); stopDrift(); hls?.destroy(); hls = null
      // The TV's native player is let go with the element: its timer and observer otherwise ran on, on an element nobody had.
      if (v) { v.onpause = null; releaseVideo(v); if (v.__native) v.__unnative(); v.remove(); v = null }
      // Nothing about the old file carries over to the new one. Its "on the box" share kept the bar (and the drag-to-seek
      // that a whole file allows) at the old file's level, the old poll kept running beside the new one's, and its credits
      // moment could bring up "Up next" in the middle of the new copy, which is cut differently.
      haveFrac = 0; stuckRetried = false; creditAt = null; creditDur = -1; creditFrom = null; creditChecked = 0; prefetched = false; skipNow = []; introWanted = false; autoSkipped = null; if (skipUp) { skipUp = null; const sb = $('#pskip'); if (sb) sb.hidden = true }
      // A new source is a new file, so the box goes and its countdown with it: leaving the interval running would send the
      // viewer to the next episode while the episode they are watching is still being fetched.
      clearInterval(cdT); upNextBox = null
      $('.p-next')?.remove()
      // Nor does how much of the old copy was here: the new one is on the box or it is a download, and the screen follows that
      // (begin, showWaiting). The download screen stays up only if it was up, until the server has said which.
      fetching = false; seenWhole = false; shortSeen = 0; fetchSeenAt = null; rate = 0; barAt = 0
      if (wasPlaying) endFirstScreen()
      restoreWait(); $('#msg').textContent = 'Finding a faster source…'; msgNow = ''
      t0 = Date.now(); begin({ carry, auto })
    }
    /**
     * A copy that delivers nothing is changed for the next-best one by itself, as the README promises: no byte of the file
     * for 25 seconds while the engine is fetching it (noDataStep), at most AUTO_SWITCHES times an episode. Read from the
     * wait screen's status (statusTick) until the picture starts.
     */
    const AUTO_SWITCHES = 2
    let autoSwitches = 0, dataSeen = null // { frac, at }: the file's progress, and when it last grew
    function noDataCheck(s) {
      if (!alive || started || !play || autoSwitches >= AUTO_SWITCHES || document.querySelector('.pin-modal')) return
      const step = noDataStep(dataSeen, s, Date.now())
      dataSeen = step.seen
      if (!step.dead) return
      clog('autoswitch', {}, { torrent: play.torrentId, state: s.state ?? null, seeds: s.seeds ?? null, n: autoSwitches + 1 })
      switchSource('No data arrived for 25 seconds, so another source was tried', true)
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
     * Only for the screens that show it: a first download (asked for as soon as the server says it is one, so it is there by
     * the time the screen is) and an error. An episode on the box never shows it, so it is not fetched or decoded for one.
     */
    let artAsked = false
    function paintArt() {
      const frame = $('#pframe'), glow = $('#part')
      if (!frame || !glow || artAsked) return
      artAsked = true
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
    let wyw = false, factsP = null
    function startWhileYouWait() {
      if (wyw || !$('#pwhile') || !play) return
      wyw = true
      paintArt()
      $('#wait').classList.add('first')
      // The facts card's place is kept from the start (style.css, .p-wait.first), so it fades in where it stands; with no facts
      // to show it is given up instead.
      // Nothing about the show anywhere: the episode's own summary fills the card, so it is still there beside "Watch this
      // while you wait"; only with neither is its place given up.
      const none = () => {
        if (!alive || started) return
        const o = String(play?.overview ?? '').trim()
        if (o.length >= 40) showFacts({ facts: [{ tag: 'This episode', text: o }], source: null })
        else $('#wait')?.classList.add('nofacts')
      }
      (factsP ?? api(`/api/series/${seriesId}/facts`)).then((r) => { if (!alive || started) return; if (r?.facts?.length) showFacts(r); else none() }).catch(none)
      if (previewsOn() && navigator.onLine) frameTrailer()
      // Asked now, shown later (offerMeanwhile): with nothing to suggest, its place beside the facts is given up from the
      // start, so the facts card has the width to itself rather than changing size later.
      meanP ??= api(`/api/meanwhile?not=${encodeURIComponent(seriesId)}`).catch(() => null)
      meanP.then((r) => { if (alive && !started && !r?.item) $('#wait')?.classList.add('nomean') })
    }
    /** The download screen put away: what plays next is on the box, or not yet known not to be. */
    function endFirstScreen() {
      $('#wait')?.classList.remove('first', 'nofacts', 'nomean')
      frameTr?.(true); clearInterval(tipT)
      wyw = false; factsP = null; meanwhileAsked = false; meanP = null; meanStep = null
      $('#pmean')?.remove()
      for (const id of ['#pwhile', '#pnow', '#psub']) if ($(id)) $(id).hidden = true
    }
    /**
     * The first download's window: the show's trailers, then its clips (the cast and makers talking about it, looks behind
     * it), one after another and round again for as long as the download takes -- all English (the server sees to that).
     * Each one fades into the next instead of dropping back to the banner between them:
     * - elsewhere, two YouTube players take turns: the next is loaded (cued, paused, unseen) while the one showing plays,
     *   started a couple of seconds before that one ends, and once its picture is really moving (ytSettled) it fades in over
     *   it as the sound passes across;
     * - on a television, which may not decode two videos at once, the last frame of the one ending is held (drawn onto a
     *   canvas, its video let go), and the next fades in over that still.
     * YouTube picks its picture by the size of its player, and the window is small, so its player is laid out at 720p or
     * more and scaled down to fit (sharp, where a player the window's own size was given 360p).
     */
    function frameTrailer() {
      const frame = $('#pframe'); if (!frame) return
      let dead = false, reel = [], n = 0, cur = null, next = null, watch = null, ro = null, k = 0
      const LEAD = 2.2 // seconds before the end that the next one is started
      const CUE = 9 // seconds before the end that the next one is loaded
      const FADE_MS = 900
      frameTr = (now = false) => {
        if (dead) return
        dead = true; frameTr = null; clearInterval(watch); ro?.disconnect()
        for (const sl of [next, cur]) if (sl) drop(sl, now)
        cur = next = null
      }
      /** Take a slot away: its sound eased out (at once when `now`), then its player and box. */
      const drop = (sl, now = false) => {
        sl.gone = true; sl.settling?.(); sl.box.classList.remove('on')
        const end = () => { sl.sound?.cancel(); try { sl.player?.destroy?.() } catch { /* gone */ } setTimeout(() => sl.box.remove(), now ? 0 : FADE_MS) }
        if (now || !sl.sound) end(); else sl.sound.down(TRAILER_SOUND_OUT_MS, end)
      }
      /** YouTube's player laid out big enough to be given a sharp picture, scaled down to cover the window. */
      const fit = () => {
        const fw = frame.clientWidth, fh = frame.clientHeight
        if (!fw || !fh) return
        const w = Math.round(Math.max(1280, Math.min(1920, fw * (devicePixelRatio || 1))))
        const h = Math.round(w * 9 / 16)
        frame.style.setProperty('--trw', w + 'px'); frame.style.setProperty('--trh', h + 'px')
        frame.style.setProperty('--trs', String(Math.max(fw / w, fh / h) * 1.04))
      }
      /** A player for reel[i] in a box of its own, unseen until it is shown. `go`: play at once (else loaded and held). */
      const slot = (i, go) => {
        const id = reel[i % reel.length], sl = { i: i % reel.length, id, box: document.createElement('div'), player: null, sound: null, last: -1, settled: false, settling: null, gone: false, go }
        sl.box.className = 'pf-tr'; frame.appendChild(sl.box)
        const ph = document.createElement('div'); ph.id = 'pftp' + (++k); sl.box.appendChild(ph)
        const events = {
          onReady: (e) => {
            if (dead || sl.gone) return
            e.target.mute(); sl.sound = trailerSound(e.target)
            try { e.target.getIframe?.()?.setAttribute('tabindex', '-1') } catch { /* fine */ }
            if (sl.go) e.target.playVideo()
          },
          onStateChange: (e) => {
            if (dead || sl.gone) return
            sl.last = e.data
            if (e.data === 2 && sl.sound?.refused()) return
            if (e.data === 1 && !sl.settled) sl.settling ??= ytSettled(sl.player, () => sl.last, () => { sl.settling = null; if (!dead && !sl.gone) { sl.settled = true; shown(sl) } })
            else if (e.data === 0 && sl === cur) ended()
          },
          // Private, removed or not embeddable: out of the reel, and the next one tried; with none left the banner stays.
          onError: () => {
            if (dead || sl.gone) return
            const at = reel.indexOf(sl.id)
            if (at >= 0) reel.splice(at, 1)
            drop(sl, true)
            if (sl === next) next = null
            if (!reel.length) { frameTr?.(true); return }
            if (sl === cur) { cur = null; begin(next ? null : Math.max(0, at) % reel.length) }
          },
        }
        if (isTv) { $('#' + ph.id, sl.box)?.remove(); const h = document.createElement('div'); sl.box.appendChild(h); sl.player = videoTrailer(h, `/api/trailer/${seriesId}/video?v=${encodeURIComponent(id)}`, events); if (!go) try { sl.player.pauseVideo() } catch { /* fine */ } }
        else sl.player = new YT.Player(ph.id, { videoId: id, host: 'https://www.youtube-nocookie.com',
          playerVars: { ...ytIdentity(), autoplay: go ? 1 : 0, mute: 1, controls: 0, disablekb: 1, fs: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3, cc_load_policy: 0 },
          events })
        return sl
      }
      /** A slot's picture is really moving: it fades in (over the one before, which then goes), its sound swelling in. */
      const shown = (sl) => {
        if (sl === next) {
          const was = cur; cur = sl; next = null
          if (was) { was.sound?.down(FADE_MS); setTimeout(() => { if (!was.gone) drop(was, true) }, FADE_MS + 60) }
        }
        if (sl !== cur) return
        sl.box.classList.add('on'); ambEnd(); sl.sound?.up()
      }
      /** Where in the reel the one after this slot is (by its video, since a video that fails is taken out of the reel). */
      const after = (sl) => { const at = reel.indexOf(sl.id); return at < 0 ? sl.i % reel.length : (at + 1) % reel.length }
      /** Start with reel[i] (or whatever comes next when `i` is null). */
      const begin = (i) => {
        if (dead || !reel.length) return
        if (i == null) { if (next) { next.go = true; try { next.player.playVideo() } catch { /* not ready */ } return } i = n }
        n = i % reel.length
        if (next) { drop(next, true); next = null }
        cur = slot(n, true)
      }
      /** The one showing came to its end before the next was moving: the next starts now; on a TV its last frame holds meanwhile. */
      const ended = () => {
        if (!cur) return
        if (isTv) hold(cur)
        if (!next) next = slot(after(cur), true)
        else { next.go = true; try { next.player.playVideo() } catch { /* not ready */ } }
      }
      /** A television's ended video, its last frame kept on a canvas in its place and the video itself let go. */
      const hold = (sl) => {
        if (sl.held) return
        sl.held = true
        try {
          const v = sl.player.getIframe(), c = document.createElement('canvas')
          c.width = v.videoWidth || 640; c.height = v.videoHeight || 360; c.className = 'pv-vid'
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height)
          sl.box.appendChild(c)
        } catch { /* no frame to keep: the banner shows through for a moment */ }
        sl.sound?.cancel()
        try { sl.player.destroy() } catch { /* gone */ }
      }
      ;(async () => {
        // Still being looked up on the box (a show nobody has opened before): asked again for a few seconds.
        let r = null
        for (let tries = 0; tries < 4 && !dead; tries++) {
          try { r = await api(`/api/trailer/${seriesId}`) } catch { return }
          if (!r?.pending) break
          await new Promise((res) => setTimeout(res, 4000))
        }
        reel = [...new Set([...(r?.ids ?? []), ...(r?.clips ?? [])])]
        if (dead || !reel.length) return
        // The television plays the box's own copies: every one of them is fetched ahead, sharp, while the first plays.
        if (isTv) api(`/api/trailer/${seriesId}/prep?all=1`).catch(() => {})
        else try { await ytApi() } catch { return }
        if (dead || !frame.isConnected) return
        fit(); ro = new ResizeObserver(fit); ro.observe(frame)
        begin(0)
        // Each quarter second: the next one loaded a few seconds before the end of the one showing, and started just before it.
        watch = setInterval(() => {
          if (dead || !cur?.settled || cur.held || reel.length < 1) return
          let d = 0, t = 0
          try { d = Number(cur.player.getDuration()) || 0; t = Number(cur.player.getCurrentTime()) || 0 } catch { return }
          if (!d) return
          const left = d - t
          // (A television loads nothing ahead: its <video> plays as soon as it is made, and it may not decode two at once.
          // It starts the next one at the end, over the held last frame: see ended.)
          if (isTv) return
          if (!next && left <= CUE) next = slot(after(cur), false)
          if (next && !next.go && left <= LEAD) { next.go = true; try { next.player.playVideo() } catch { /* not ready yet: onReady plays it */ } }
        }, 250)
      })()
    }
    /**
     * The facts card. Where the layout lets the text fill its card (a screen wider than it is tall, where the card is as tall
     * as the window beside it), it holds as many whole facts as fit, one paragraph each, never scrolling; when not even one
     * fits it shows the one, cut to the whole lines there is room for, ending in an ellipsis. Elsewhere (an upright phone's
     * short card) one fact at a time, cut by the stylesheet. Whenever there are facts not on the card, it moves on to the
     * next ones every twenty seconds. Laid out again (from the same fact) whenever the card changes size.
     */
    const FACT_TURN = 20_000
    function showFacts(r) {
      const w = $('#pwhile'); if (!w) return
      const f = r.facts; let at = 0, shown = 1
      w.hidden = false
      w.classList.add('facts'); $('#phint').classList.add('src')
      const p = $('#pwo')
      const tagOf = (x) => x.tag === 'This episode' ? 'About this episode' : `Did you know · ${x.tag}`
      const one = (x) => {
        p.style.display = ''; p.style.maxHeight = ''; p.style.webkitLineClamp = ''
        p.textContent = x.text
        const cs = getComputedStyle(p)
        if (cs.alignSelf !== 'stretch' || !p.clientHeight) return
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5 || 20
        const lines = Math.max(1, Math.floor((p.clientHeight + 1) / lh))
        p.style.webkitLineClamp = String(lines); p.style.maxHeight = Math.floor(lines * lh) + 'px'
      }
      /** Lay the card out from fact `at`: how many whole facts it holds (at least the one). */
      const fill = () => {
        p.hidden = false
        let k = 0
        if (f.length > 1 && getComputedStyle(p).alignSelf === 'stretch') {
          p.style.maxHeight = ''; p.style.webkitLineClamp = 'none'; p.style.display = 'block'
          p.textContent = ''
          if (p.clientHeight) {
            for (; k < f.length; k++) {
              const el = document.createElement('span'); el.className = 'fx'; el.textContent = f[(at + k) % f.length].text
              p.append(el)
              if (p.scrollHeight > p.clientHeight + 1) { el.remove(); break }
            }
          }
        }
        if (k < 2) { one(f[at % f.length]); k = 1 }
        shown = k
        $('#pwt').textContent = k > 1 ? (f.slice(at, at + k).concat(f.slice(0, Math.max(0, at + k - f.length))).every((x) => x.tag === 'This episode') ? 'About this episode' : 'Did you know') : tagOf(f[at % f.length])
        const from = (at % f.length) + 1, to = ((at + k - 1) % f.length) + 1
        const where = k >= f.length || f.length < 2 ? '' : k > 1 ? `${from}–${to} of ${f.length}` : `${from} of ${f.length}`
        $('#phint').textContent = [r.source?.name, where].filter(Boolean).join(' · ')
        $('#phint').classList.add('in')
      }
      fill()
      if (window.ResizeObserver) {
        let size = ''
        new ResizeObserver(() => {
          if (!alive) return
          const now = `${w.clientWidth}x${w.clientHeight}`
          if (now !== size) { size = now; fill() }
        }).observe(w)
      }
      tipT = setInterval(() => {
        if (!alive || started) { clearInterval(tipT); return }
        if (shown >= f.length) return // every fact is on the card already
        w.classList.add('swap'); setTimeout(() => { at = (at + shown) % f.length; fill(); w.classList.remove('swap') }, 320)
      }, FACT_TURN)
    }
    let fetching = false // the file has been seen short of complete on this opening
    let shortSeen = 0 // how many answers in a row have said the file is being fetched
    let seenWhole = false // the file has been seen all on the box at least once on this opening
    // What the engine says while it is really fetching a file. Anything else -- re-checking a finished file after a restart
    // (checking*), reading it back in (checkingResumeData), moving it, stopped -- is an episode that is already here.
    const FETCHING = /^(downloading|forcedDL|metaDL|forcedMetaDL|stalledDL|queuedDL)$/
    let rate = 0, barAt = 0 // the download speed, smoothed; how far the bar has got (it never goes back)
    let fetchSeenAt = null, fetchSeenFrac = 0 // when the engine first said it was fetching this file, and how much was here then
    /**
     * How much of the file has to be here before the episode can start and play to the end without catching up with the
     * download. The engine fetches in order, so that is 1 - speed / bitrate, the bitrate being the file's size over how long
     * it runs (the probe's length once the server has read the file, TMDB's runtime before that, 45 minutes when neither is
     * known), with a margin for the speed dipping. Never less than the opening stretch the player needs in hand.
     */
    function playableAt(s) {
      const size = s.size || 0
      if (!size) return 1
      const secs = s.duration > 0 ? s.duration : play?.runtime > 0 ? play.runtime * 60 : 45 * 60
      const head = Math.min(1, Math.max(0.02, (24 << 20) / size))
      return Math.min(1, Math.max(head, 1 - (rate * 0.8) / (size / secs)))
    }
    function showWaiting(s, waited) {
      const frac = Math.max(0, Math.min(1, s.fileProgress ?? 0)), pct = Math.round(frac * 100)
      // The bar runs to when the episode can START, not to the whole file: Brian, "the progress bar for the download should
      // not be the progress bar until the download is 100%. It should be the progress bar until the show can play".
      rate = rate ? rate * 0.75 + (s.dlspeed || 0) * 0.25 : (s.dlspeed || 0)
      const goal = playableAt(s)
      barAt = Math.max(barAt, Math.min(1, frac / goal))
      const barPct = Math.round(barAt * 100)
      if (frac >= 0.999) seenWhole = true
      // The server's word on whether the file is on the box, asked again every second: the answer given as the episode was
      // opened may have been a guess (the engine slow to say), and this one is not.
      if (!fetching && typeof s.onBox === 'boolean' && play) play.firstTime = !s.onBox
      // Already all on the box: what is left is the player opening it, which is the opening screen's job, not a download
      // screen with a full bar and "Ready — opening it now" over it.
      if (seenWhole && !fetching) { shortSeen = 0; return }
      // The download screen is for a first download, and only that. An episode already on the box (the server says so:
      // firstTime is false) keeps the Flix logo, slowing (slowIntro), however long it takes to open, until the picture
      // starts and the logo flies into it -- a 20-second timer used to put the download screen over it whenever the engine
      // was busy with the file (a re-check, a slow cold start of its converted sound).
      // A first download only gets it once the engine is really fetching the file, three answers in a row (three seconds):
      // the server says "first time" whenever it could not confirm the file was whole at that moment (the engine slow to
      // answer, or re-checking a finished file), and the engine can report a finished file below 100% while it re-checks it.
      // And only once bytes of THIS file are seen arriving: its own progress has to grow. The engine says "downloading"
      // (stalledDL, metaDL, queuedDL...) about a torrent it is re-adding, re-reading or busy with other files of, and the
      // download screen came up over an episode that was already here while the server was only slow to open it (Brian:
      // "it's STILL showing the download screen sometimes when it's just fetching a show"). A real download that cannot
      // get going (nobody sharing it yet) gets the screen after half a minute all the same, to say so.
      if (!fetching) {
        if (!play?.firstTime || !FETCHING.test(s.state ?? '')) { shortSeen = 0; fetchSeenAt = null; return }
        if (fetchSeenAt == null) { fetchSeenAt = Date.now(); fetchSeenFrac = frac }
        const grew = frac > fetchSeenFrac + 0.0002
        if (!grew && Date.now() - fetchSeenAt < 30_000) return
        if (!grew && ++shortSeen < 3) return
      }
      fetching = true
      // How long until it can start: the rest of the way to that point, at the smoothed speed.
      const left = rate > 0 ? Math.max(0, goal - frac) * (s.size ?? 0) / rate : 0
      // What the viewer reads: what is happening, then how long. A bar frozen at nothing reads as broken, so until bytes
      // arrive it drifts instead of sitting still.
      let head
      if (barAt >= 1) head = 'Ready — opening it now'
      else if (barPct >= 92) head = 'Almost there'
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
      // The facts and "Watch this while you wait" are there from the moment the download screen is (asked for in begin).
      if (frac < 1) { startWhileYouWait(); if (!meanwhileAsked) offerMeanwhile() }
      $('#pnow').hidden = false
      $('#pbar').classList.toggle('wait', frac <= 0)
      $('#pfill').style.width = barPct + '%'
      $('#peta').textContent = barAt >= 1 ? '' : left > 0 ? niceLeft(left * 1000) : frac > 0 ? 'Just a moment' : ''
      $('#pmore').hidden = frac >= 1
      const stats = [`${pct}% downloaded`]
      if (s.dlspeed > 0) stats.push(mbps(s.dlspeed))
      stats.push(s.seeds > 0 ? `${s.seeds} ${s.seeds === 1 ? 'person' : 'people'} sharing it` : 'nobody sharing it right now')
      $('#pstats').textContent = stats.join(' · ')
      $('#pstats').hidden = !detOpen
      $('#cnc').hidden = waited < 20000
    }
    /**
     * "Watch this while you wait": episodes already whole on the box, one per show, from other shows (shows being watched
     * first), as a carousel. The one showing is played with Play; the others are reached with the arrows beside the dots,
     * a swipe or a sideways scroll over the card, or Left and Right on a remote while Play has the highlight. Each turn
     * slides the poster and its words out one way and the next in from the other. Play leaves for the one showing; the
     * download carries on, and when it is done a card says so wherever the viewer is (readyWatch, registered as the player
     * is left).
     */
    let meanwhileAsked = false, meanP = null, meanStep = null
    async function offerMeanwhile() {
      meanwhileAsked = true
      const r = await (meanP ?? api(`/api/meanwhile?not=${encodeURIComponent(seriesId)}`).catch(() => null))
      const list = (r?.items?.length ? r.items : r?.item ? [r.item] : []).filter(Boolean)
      if (!list.length || !alive || started || $('#pmean')) return
      let at = 0, busy = null
      const many = list.length > 1
      const el = document.createElement('div')
      el.className = 'p-mean pm-car' + (many ? ' many' : ''); el.id = 'pmean'
      el.setAttribute('role', 'group'); el.setAttribute('aria-roledescription', 'carousel'); el.setAttribute('aria-label', 'Watch this while you wait')
      const item = (x) => {
        const it = document.createElement('div'); it.className = 'pm-item'
        it.innerHTML = `<img alt="" src="/api/art/${x.seriesId}/poster"><div class="pm-t"><b>${esc(x.series)}</b><span>${esc(epName(x.label))}${x.title ? ' · ' + esc(x.title) : ''}${x.left ? ` · ${x.left} min left` : ''}</span></div>`
        $('img', it).onerror = function () { this.style.visibility = 'hidden' }
        return it
      }
      el.innerHTML = `<small class="pm-h">Watch this while you wait</small><div class="pm-stage" aria-live="polite"></div>
        <button class="btn primary" type="button" id="pmgo">${I.play} Play</button>
        ${many ? `<div class="pm-nav"><button type="button" class="pm-arrow" data-d="-1" tabindex="-1" aria-label="Previous">${I.back}</button><span class="pm-dots">${list.map((_, i) => `<i${i ? '' : ' class="on"'}></i>`).join('')}</span><button type="button" class="pm-arrow" data-d="1" tabindex="-1" aria-label="Next">${I.next}</button></div>` : ''}`
      const stage = $('.pm-stage', el)
      stage.appendChild(item(list[0]))
      // the other posters fetched now, so each turn slides in a picture rather than an empty frame
      list.slice(1).forEach((x) => { const im = new Image(); im.src = `/api/art/${x.seriesId}/poster` })
      // Into its kept place under the facts (nothing moves), rising in there (style.css).
      const slot = $('#pmslot'); if (slot) slot.appendChild(el); else $('#pnow')?.after(el)
      $('#pmgo').onclick = () => { location.hash = playHref(list[at].seriesId, list[at]) }
      /** Turn the carousel by d (+1 the next, -1 the one before), round and round. */
      const step = (d) => {
        if (!many || !alive || started) return
        const was = stage.lastElementChild
        at = (at + d + list.length) % list.length
        const now = item(list[at]); stage.appendChild(now)
        el.querySelectorAll('.pm-dots i').forEach((dot, i) => dot.classList.toggle('on', i === at))
        const still = matchMedia('(prefers-reduced-motion: reduce)').matches
        busy?.finish?.()
        if (still || !now.animate) { was?.remove(); return }
        const ease = 'cubic-bezier(.22,.8,.24,1)', ms = 420
        was?.animate([{ transform: 'none', opacity: 1 }, { transform: `translateX(${-d * 55}%) scale(.9) rotateY(${d * 18}deg)`, opacity: 0 }], { duration: ms, easing: ease, fill: 'forwards' })
          .finished.then(() => was.remove(), () => was.remove())
        busy = now.animate([{ transform: `translateX(${d * 55}%) scale(.9) rotateY(${-d * 18}deg)`, opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: ms, easing: ease })
      }
      meanStep = step
      el.querySelectorAll('.pm-arrow').forEach((b) => b.onclick = (e) => { e.stopPropagation(); step(+b.dataset.d) })
      // a swipe across the card, or a sideways scroll over it (a trackpad, a mouse's tilt wheel or shift + wheel)
      let x0 = null, y0 = 0
      el.addEventListener('pointerdown', (e) => { if (!e.target.closest('button')) { x0 = e.clientX; y0 = e.clientY } })
      el.addEventListener('pointerup', (e) => {
        if (x0 == null) return
        const dx = e.clientX - x0, dy = e.clientY - y0; x0 = null
        if (Math.abs(dx) > 30 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1)
      })
      el.addEventListener('pointercancel', () => { x0 = null })
      let wheelAt = 0
      el.addEventListener('wheel', (e) => {
        const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0
        if (!many || Math.abs(dx) < 4) return
        e.preventDefault()
        if (Date.now() - wheelAt < 450) return
        wheelAt = Date.now(); step(dx > 0 ? 1 : -1)
      }, { passive: false })
      // The remote lands on it, so OK plays it -- once it can take the highlight: the screen under the logo is still hidden
      // while the logo hands over to it (introOff), and a hidden button cannot be focused.
      if (isTv) {
        let tries = 0
        const land = () => { const b = $('#pmgo'); if (!b || !alive || started) return; if (b.offsetParent) b.focus({ preventScroll: true }); else if (++tries < 20) setTimeout(land, 200) }
        land()
      }
    }
    // Leaving while it downloads is allowed and is not a fault: the download carries on and the episode is here next time.
    $('#cnc').onclick = () => { clearTimeout(timer); leavePlayer() }

    /**
     * The file's status, one answer shared by everything that reads it while the picture starts: the wait screen (every
     * second), the have-loop in attach and the subtitle loop each asked for it on their own, on timers that did not wait
     * for the last answer, so a slow box had requests piling up and answering out of order. A request in flight is joined,
     * an answer under a second old is reused, and none waits longer than ten seconds.
     */
    let statusP = null, statusAt = 0, statusVal = null, statusKey = ''
    function fileStatus() {
      const key = play ? `${play.torrentId}/${play.fileIndex}` : ''
      if (!key) return Promise.resolve(null)
      if (key === statusKey && statusP) return statusP
      if (key === statusKey && Date.now() - statusAt < 900) return Promise.resolve(statusVal)
      statusKey = key
      const p = statusP = api(`/api/stream/${key}/status`, undefined, undefined, 10_000).catch(() => null).then((r) => {
        if (statusP === p) { statusP = null; statusAt = Date.now(); statusVal = r }
        return r
      })
      return p
    }

    /**
     * Start (or, after "Try another copy", restart) the episode. Each run has its own number, and everything it awaits is
     * checked against it: a switch made while the first copy was still being asked for used to leave both start-ups
     * running, and the old one's answer could attach the old file or attach the new one a second time.
     * `carry`: where the viewer was in the copy being left. `auto`: the switch was the player's own (noDataCheck).
     */
    let beginGen = 0
    async function begin({ carry = 0, auto = false } = {}) {
      const gen = ++beginGen
      const current = () => alive && gen === beginGen
      try {
        const askedAt = Date.now()
        const got = await api('/api/watch', { seriesId: +seriesId, season: season === 'x' ? null : +season, label, avoid, play: true })
        if (!current()) return
        play = got
        clog('watch', {}, { ms: Date.now() - askedAt, position: Math.round(Number(play.position) || 0), playQuality: play.quality ?? null, next: play.next?.label ?? null, avoid })
        // An episode still to fetch: what its download screen shows (the facts, something to watch meanwhile) is asked for
        // now, so both are on it the moment it comes up rather than arriving seconds later.
        if (!play.firstTime) endFirstScreen()
        else {
          paintArt()
          factsP = api(`/api/series/${seriesId}/facts`).catch(() => null)
          meanP = api(`/api/meanwhile?not=${encodeURIComponent(seriesId)}`).catch(() => null)
        }
        // Not dropped here for a first fetch: the server says "first time" whenever it could not confirm the file was whole at
        // that moment (the download engine slow to answer, or re-checking a finished file), and dropping the splash at once
        // put the download screen over an episode that was already here. The file's own progress decides (showWaiting).
        // The position kept for the last episode says nothing about this one; another copy of the same episode carries on
        // from where the viewer was in the one it replaced.
        held = carry > 1 ? carry : 0
        // What the server holds for this file, read fresh as the episode is opened: the resume condition that outranks
        // whatever startAt the caller passed (see resumeTarget in attach).
        savedPos = Number(play.position) > 5 ? Number(play.position) : 0
        $('#pt').textContent = play.seriesName || label; $('#pe').textContent = epName(label) + (play.episodeTitle ? ' · ' + play.episodeTitle : '')
        if ($('#ptb')) { $('#ptb').textContent = play.seriesName || ''; $('#pts').textContent = epName(label) + (play.episodeTitle ? ' · ' + play.episodeTitle : '') }
        $('#rep').hidden = false
        const qc = $('#q'); qc.textContent = play.quality; qc.hidden = false
        // The wait screen's numbers, once a second until the picture starts -- and then no more: this used to keep asking
        // every second for the whole episode, a request (and a call into qBittorrent) a second spent on a screen nobody
        // could see any more. The next ask waits for the last answer.
        const statusTick = async () => {
          if (!current() || started) return
          const st = await fileStatus()
          if (!current() || started) return
          if (st && !st.error) { showWaiting(st, Date.now() - t0); noDataCheck(st) }
          if (current() && !started) timer = setTimeout(statusTick, 1000)
        }
        clearTimeout(timer)
        timer = setTimeout(statusTick, 1000)
        // Opening a file that is still arriving can take longer than a proxy in front of Flix will hold a request open
        // (Cloudflare gives up at 100 s with a 524) while the download itself carries on fine. That is a wait, not a fault:
        // asked again, for as long as the file is still being fetched, rather than putting "Flix answered 524" over a bar
        // that is still moving.
        // The same goes for a file the server could not read yet because the part it needs has not arrived (`arriving`:
        // ffprobe's "End of file" on a partly downloaded episode). That one is asked again for as long as it takes: the
        // wait screen, its bar and its Back button stay up, and the episode opens once enough of it is here.
        for (let n = 0; ; n++) {
          try { await loadInfo(0, play.position); break } catch (e) {
            if (!current()) return
            const slow = e.gateway || e.status === 503 || /did not answer|took too long/i.test(e.message)
            if (started || (!e.arriving && (!slow || !(fetching || play.firstTime) || n >= 40))) throw e
            clog('inforetry', {}, { n, status: e.status ?? null, message: String(e.message).slice(0, 120) })
            await new Promise((r) => setTimeout(r, 3000))
            if (!current() || started) return
          }
        }
      } catch (e) {
        if (!current()) return
        // The player's own switch found no other copy: back to the one it left, which may yet get going, and no more
        // switching by itself for this episode. Only the viewer's "Try another copy" ends on "no other source".
        if (auto && e.status === 404 && avoid.length) {
          avoid.pop(); autoSwitches = AUTO_SWITCHES; tries = Math.max(0, tries - 1)
          clog('autoswitch', {}, { none: true })
          return begin({ carry })
        }
        // No room for this episode: offer to make some ("running low" when it was the next episode starting on its own), then try again.
        if (e.space && !play) {
          const ok = await spaceModal({ need: e.need, auto: autoRun > 0 })
          if (!current()) return
          if (ok) return begin({ carry })
        }
        fail(e.message, e.status)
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
      // No track named: the language this device prefers goes with the ask, and the box picks the track (see pickAudio), so
      // a file whose first track is another language is not answered -- and converted -- for that track first.
      const wantLang = store.get('audio', null) || 'eng'
      await nativeReady() // the TV app's codecs, which its message port answers a moment after the page starts
      const q = [a ? 'a=' + a : 'al=' + encodeURIComponent(wantLang), qAsk() ? 'q=' + qAsk() : '', convertPic ? 'x=1' : '', 'cv=' + [...CAN_PLAY, ...nativeAudio()].join(',')].filter(Boolean).join('&')
      const infoAskedAt = Date.now()
      const got = await api(`${base}/info${q ? '?' + q : ''}`)
      if (seq !== infoSeq || !alive) return
      info = got
      skipNow = skipSpans(info) // where the skip button belongs in this file (a new source can differ)
      clog('info', {}, { ms: Date.now() - infoAskedAt, asked: q.replace(/cv=[^&]*/, '').slice(0, 60), seekable: !!got.seekable, converting: !!got.converting, qualities: got.qualities ?? [], subs: (got.subs ?? []).length, audioTracks: (got.audio ?? []).length })
      // The audio language chosen on this device wins over the file's default track, and with no choice made yet that is
      // English: an anime release's first track is usually Japanese, with the English dub second. Subtitles stay on either way.
      // A box too old to know "al" still answers with the first track: then it is asked again for the right one.
      if (!a && !(info.audioIndex > 0)) {
        const i = pickAudio(info.audio, wantLang)
        if (i > 0) return loadInfo(i, startAt)
      }
      if (!alive) return
      if (info.mode === 'hls' && !window.Hls) { await loadHls(); if (seq !== infoSeq || !alive) return }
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
    // One sample a second, each a single frame callback asked for by the sample itself: a callback that re-armed itself on
    // every frame woke the page 24-60 times a second for the whole episode to keep one number fresh. The pending callback
    // belongs to one element (`frameEl`), so a new element -- "Try another copy" replaces it -- gets its own rather than
    // the measurement stopping for good, and closing the player (or its error screen) cancels it with the timer.
    let driftT = null, frameEl = null, frameReq = 0, skewBase = [], driftOver = 0, driftSentAt = 0, resyncAt = 0
    const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1] }
    function stopDrift() {
      clearInterval(driftT); driftT = null
      if (frameEl && frameReq) try { frameEl.cancelVideoFrameCallback?.(frameReq) } catch { /* gone */ }
      frameEl = null; frameReq = 0
    }
    function startDrift() {
      stopDrift()
      skewBase = []; driftOver = 0; driftSentAt = 0
      if (!v?.requestVideoFrameCallback) return // the TV's native player and older browsers: nothing to measure with
      driftT = setInterval(sampleDrift, 1000)
    }
    function sampleDrift() {
      // A hidden page draws no frames while the sound plays on (a phone's screen off, the app behind another): the gap
      // there is the browser resting the picture, not drift, and it filled the log with "drift" that nobody could see.
      if (document.hidden) { driftOver = 0; return }
      if (!alive || !v || v.paused || v.seeking || v.readyState < 2 || !(v.currentTime > 1)) return
      if (frameEl === v && frameReq) return // last second's frame has not come yet
      const el = v
      frameEl = el
      frameReq = el.requestVideoFrameCallback((_now, md) => { if (frameEl === el) frameReq = 0; measureDrift(el, md.mediaTime) })
    }
    function measureDrift(el, frameMt) {
      if (!alive || v !== el || el.paused || el.seeking || el.readyState < 2 || !(el.currentTime > 1)) return
      const skew = el.currentTime - frameMt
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
      selfAt = Date.now(); attachAt = performance.now()
      /**
       * A source is never swapped UNDER a running pipeline. Destroying the playlist and setting the next one left the
       * element's own audio output carrying the clock of the source that had gone, and picture and sound then ran at
       * different speeds for the rest of the episode -- the one thing a stop and a restart fixes, because a restart tears
       * the whole pipeline down (reported 2026-11-04: "the sound does not match up to the video"). So an attach that
       * replaces a source goes through exactly the teardown a fresh open starts from: paused, playlist destroyed, src
       * removed, load() run. What it lands back on is heldPos(), never the clock load() has just zeroed.
       */
      listLive = null // a new source: its list is judged afresh (durEl)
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
        const at = resumePoint({ clock: v && v.currentTime, held, saved: savedPos, asked: startAt })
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
          ambEnd()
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
        v.addEventListener('seeking', () => { if (started) markSeek() })
        for (const ev of ['playing', 'seeked', 'canplay', 'pause', 'emptied']) v.addEventListener(ev, () => spin(false))
        // ...and a clock that is moving takes it away whatever the element says. A TV's WebView playing at the edge of what
        // has arrived can stay at HAVE_CURRENT_DATA (2) and never fire 'playing' or 'canplay' after a stall or a seek, so
        // the ring sat over a show that had long since carried on.
        let spinT = -1
        v.addEventListener('timeupdate', () => { if (!v.paused && !v.seeking && spinT >= 0 && v.currentTime > spinT) spin(false); spinT = v.currentTime })
        const haveStatus = async () => {
          const st = await fileStatus()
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
        // The screensaver waits a full minute from the pause itself, not from whenever the mouse or remote last moved.
        v.addEventListener('pause', () => { if (alive && started && !holding) wake() })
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
          if (now - creditChecked > 1000) {
            creditChecked = now
            const m = creditMoment(info, durEl())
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
          const dur = knownDuration(info, durEl())
          if (!prefetched && dur && v.currentTime / dur >= 0.6) {
            prefetched = true // watched past 60%: line up the next episode, so "Up next" is instant
            const where = { seriesId: +seriesId, season: season === 'x' ? null : +season, label, torrentId: play.torrentId, fileIndex: play.fileIndex }
            api('/api/prefetch', where).then((r) => { if (r?.noRoom && alive) noRoomNext(where, r.noRoom.need) }).catch(() => {})
          }
        }
        // Only while the player is open: closing it pauses the element as it lets it go (the TV's native player fires that
        // pause at once), and that pause came after the final write -- a later, non-final one that replaced "watched" in the
        // queue of writes still to send.
        v.onpause = () => { if (alive) report() }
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
        // Whether the list is still growing (no end marker yet): see durEl.
        const lister = hls
        hls.on(Hls.Events.LEVEL_LOADED, (_, d) => { if (hls === lister && d?.details) listLive = !!d.details.live })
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
        const el = v, myAttach = attachAt
        let tries = 0
        const jump = () => {
          if (!alive || v !== el || userSeekAt > myAttach || tries >= 6) return stop()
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
            if (!alive || v !== el || userSeekAt > myAttach) return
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
        // A picture that is plainly playing is not stuck, whatever the first-frame bookkeeping missed (a 'playing' that never
        // came, a clock that did not move across a look): opening it again restarted a show half a minute in. It counts as
        // started now, which is what the missed 'playing' would have done.
        if (isPlaying(v)) { clog('stucknot', {}, { t: Math.round(v.currentTime) }); v.dispatchEvent(new Event('playing')); return }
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
    const canReport = () => started && !!v && (seekedHere() || !resumeAt || Math.abs(v.currentTime - resumeAt) < 30 || v.currentTime > resumeAt || Date.now() - startedAt > 120_000)
    function report(ended) {
      if (!v || !play) return
      if (!isFinite(v.duration) && !info?.duration) return
      if (ended !== true && !canReport()) return
      // The position this play holds, not the element's raw clock: a step-down, a media-error recovery or a reload takes
      // that clock to 0 for a moment, and a write in that moment (past the two-minute guard above) saved 0:00. `held`
      // follows the viewer's own seeks backwards too (setT), so this is never ahead of where they chose to be.
      const position = ended === true ? (Number(info?.duration) || v.currentTime) : Math.max(v.currentTime || 0, held)
      const duration = knownDuration(info, durEl())
      // The server is being told where this file is: that is now the freshest point it holds, and a later attach must
      // resume from here rather than from a startAt captured before this write.
      if (position > 5) savedPos = position
      return saveProgress({ torrentId: play.torrentId, fileIndex: play.fileIndex, position, duration, ended: ended === true },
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
    /* An episode opened partway through simply carries on from where it was left: no card asks whether to resume or
       start over (it used to, and could sit over the picture once it was playing). */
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
        if (Date.now() - autoSkipped.at < 6000 && !span) { if (b.hidden) { b.firstChild.textContent = 'Watch intro '; b.classList.add('back'); b.hidden = false; b.classList.remove('out'); cueFocus() } return }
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
        cueFocus() // only while the bar is away; otherwise the moment it goes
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
      // The episode as the show page knows it (meta, loaded with the player): the first lines of what it is about, so the
      // card says what comes next rather than only its number. No picture: not every episode has one, and the card is
      // the same card every time.
      const known = meta?.episodes?.find((e) => e.label === nx.label && (e.season ?? null) === (nx.season ?? null))
      const about = known?.overview
      const box = document.createElement('div'); box.className = 'p-next'
      box.innerHTML = `<small>Up next</small><b>${esc(epName(nx.label))}${nx.title ? ' · ' + esc(nx.title) : ''}</b>${about ? `<p class="p-next-o">${esc(about)}</p>` : ''}<div class="actions"><button class="btn primary" id="nn">${I.play} Play now</button><button class="btn" id="nc">Not now</button></div><div class="cd"><i id="cdb"></i></div>`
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
        const d = knownDuration(info, durEl())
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
      // It shows once the bar is away, with Play now highlighted (cueFocus). The file having run out is no reason to keep
      // the bar up over it.
      if (v?.ended) hideBar(); else cueFocus()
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
        const st = await fileStatus()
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
      // Only the header is wanted: a HEAD runs the same route (it starts the measurement too) without sending the
      // subtitle, which this downloaded whole every fifteen seconds, up to twenty-one times a start.
      const r = await fetch(s.url + '?r=' + Date.now(), { method: 'HEAD', cache: 'no-store' }).catch(() => null)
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
    /** What the quality button says: the size playing now, and under Auto that Auto chose it ("AUTO · 1080p"). The size is
        the converted cut when one is playing, else the original file's own (info.source), and AUTO alone when neither is known. */
    function qLabel(set) {
      const h = info.quality || info.source || 0
      if (set === 'auto') return h ? `AUTO \u00b7 ${h}p` : 'AUTO'
      return h ? h + 'p' : 'HD'
    }
    function wireQuality() {
      const btn = $('#pq')
      const sizes = info.qualities || []
      btn.hidden = !sizes.length
      btn.textContent = qLabel(qSetting())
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
        m.innerHTML = `<div class="who">Quality</div>` + row('auto', 'Auto' + (pick === 'auto' && (info.quality || info.source) ? ` (${info.quality || info.source}p now)` : '')) + row('orig', 'Original') +
          sizes.map((h) => row(h, `${h}p \u00b7 slow connection`)).join('')
        btn.parentElement.appendChild(m)
        m.querySelectorAll('button[data-q]').forEach((b) => b.onclick = async (ev) => {
          ev.stopPropagation(); closePlayerMenu(m, btn)
          const val = b.dataset.q === 'auto' || b.dataset.q === 'orig' ? b.dataset.q : Number(b.dataset.q)
          if (val === 'auto') autoQuality = 0 // a fresh start: the original first, stepping down again only if it stalls
          store.set('quality', val)
          if (qAsk() === (info.quality || 0)) { btn.textContent = qLabel(val); return }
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
 * One look at a file's status while its picture has not started: has this copy delivered nothing for long enough to be
 * given up on? `seen` is what the last look kept ({ frac, at }: the file's progress and when it last moved), and the answer
 * is what to keep for the next one and whether the copy is dead. Only a file the engine is actually fetching counts --
 * not one that is whole, being checked, moved or queued behind others -- and any byte of it arriving, or any speed at
 * all, starts the wait again.
 */
/* no-data */
const NO_DATA_MS = 25_000
function noDataStep(seen, s, now) {
  const frac = Number(s?.fileProgress) || 0
  if (frac >= 0.999 || !/^(downloading|forcedDL|metaDL|forcedMetaDL|stalledDL)$/.test(String(s?.state ?? ''))) return { seen: null, dead: false }
  if (!seen || frac > seen.frac || Number(s?.dlspeed) > 0) return { seen: { frac, at: now }, dead: false }
  if (now - seen.at < NO_DATA_MS) return { seen, dead: false }
  return { seen: null, dead: true }
}
/* end-no-data */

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
