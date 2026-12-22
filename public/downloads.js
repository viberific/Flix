/**
 * Episodes saved on this device for watching without a connection (1080p at most; the server makes the file).
 * Everything lives in Cache Storage under /_offline/..., which the service worker answers (with byte ranges) even when the server
 * can't be reached. An episode appears in the list only once all of it is saved, so a half-finished download never shows up.
 */
const CACHE = 'flix-downloads'
const P = '/_offline/'
export const idOf = (seriesId, season, label) => `${seriesId}-${season ?? 'x'}-${String(label).replace(/[^A-Za-z0-9]+/g, '_')}`
export const videoUrl = (id) => `${P}video/${id}`
export const imgUrl = (id) => `${P}img/${id}`
const metaUrl = (id) => `${P}meta/${id}`

const open = () => caches.open(CACHE)
export const supported = () => 'caches' in self && 'serviceWorker' in navigator

/*
 * The list of saved episodes is read from Cache Storage once and kept: every page change, every show page and every progress
 * write used to open and parse every record again. Anything this file writes or deletes drops the copy, and so does coming
 * back to the app (another tab of it may have saved or deleted something meanwhile).
 */
let listed = null
const forget = () => { listed = null }
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (!document.hidden) forget() })

export async function list() {
  if (!supported()) return []
  listed ??= scan().catch(() => { listed = null; return [] })
  return (await listed).slice()
}
async function scan() {
  const c = await open(), keys = await c.keys()
  const metas = keys.filter((r) => new URL(r.url).pathname.startsWith(P + 'meta/'))
  const all = (await Promise.all(metas.map((k) => c.match(k).then((r) => r?.json()).catch(() => null)))).filter(Boolean)
  sweepOnce(c, keys, all)
  return all.sort((a, b) => b.savedAt - a.savedAt)
}
export async function get(id) { try { return await (await (await open()).match(metaUrl(id)))?.json() } catch { return null } }
async function putMeta(c, m) { forget(); await c.put(metaUrl(m.id), new Response(JSON.stringify(m), { headers: { 'content-type': 'application/json' } })); forget() }

/*
 * The video is written first and its record last, so an app closed or refreshed in between (the poster and subtitles come in
 * between) left a gigabyte-sized file that no list showed and nothing ever deleted. Once a visit, anything saved under an
 * episode that has no record and is not being saved right now is thrown away. "Right now" includes another tab of the app:
 * each save holds a Web Lock named after its episode while it runs.
 */
let swept = false
const lockName = (id) => `flix-dl:${id}`
async function sweepOnce(c, keys, metas) {
  if (swept) return
  swept = true
  try {
    const known = new Set(metas.map((m) => m.id))
    const held = new Set(((await navigator.locks?.query?.())?.held ?? []).map((l) => l.name))
    for (const k of keys) {
      const [kind, id] = new URL(k.url).pathname.slice(P.length).split('/')
      if (kind === 'meta' || !id || known.has(id) || active.has(id) || held.has(lockName(id))) continue
      await c.delete(k).catch(() => {})
    }
  } catch { /* tried again on the next visit */ }
}

/** Throw away every saved episode on this device (a television keeps none). */
export async function clear() { forget(); if ('caches' in self && await caches.has(CACHE)) await caches.delete(CACHE) }

export async function remove(id) {
  forget()
  const c = await open()
  for (const k of await c.keys()) if (new URL(k.url).pathname.slice(P.length).split('/')[1] === id) await c.delete(k)
  forget()
}

/*
 * Each episode's record is read, changed and written back one change at a time. Two at once (the player's ten-second write
 * and its last one on the way out, or a write landing while a sync is out) both read the old record and the second write
 * undid the first: an episode played to the end reopened at its very end, and a "watched" could be lost.
 */
const chains = new Map()
function serial(id, fn) {
  const run = (chains.get(id) ?? Promise.resolve()).then(fn, fn)
  const tail = run.catch(() => {})
  chains.set(id, tail)
  tail.then(() => { if (chains.get(id) === tail) chains.delete(id) })
  return run
}
let pendingSeq = 0
/** Whether any record may hold something the server has not heard yet: null until the first look. */
let anyPending = null

/** Position / watched state for an episode that is watched offline; `pending` is sent to the server the next time it can be reached. */
export function saveProgress(id, position, duration, ended) {
  return serial(id, async () => {
    const c = await open(), m = await get(id)
    if (!m) return
    m.position = ended ? 0 : position; m.duration = duration || m.duration; m.watched = m.watched || !!ended
    // seq tells a sync which write it sent: a newer one that lands while it is out stays pending.
    m.pending = { position, duration: duration || m.duration, ended: !!ended || !!m.pending?.ended, seq: `${Date.now()}.${++pendingSeq}` }
    await putMeta(c, m)
    anyPending = true
  })
}
/** Tell the server about anything watched while offline. `send(m)` posts one episode; failures stay queued.
    One sync at a time: a call while one is running makes it look once more when it is done. */
let syncing = null, syncAgain = false
export function syncPending(send) {
  if (syncing) { syncAgain = true; return syncing }
  syncing = (async () => {
    try {
      do {
        syncAgain = false
        if (anyPending === false) break // nothing written since the last look found nothing to send
        let left = false
        const seq0 = pendingSeq
        for (const m of await list()) {
          if (!m.pending) continue
          try {
            await send(m)
            await serial(m.id, async () => {
              const c = await open(), cur = await get(m.id)
              // Only what was sent is taken off: a write that landed while the request was out is still owed to the server.
              if (cur?.pending && cur.pending.seq === m.pending.seq) { delete cur.pending; await putMeta(c, cur) } else if (cur?.pending) left = true
            })
          } catch { left = true /* try again later */ }
        }
        anyPending = left || pendingSeq !== seq0 // a write that landed during the look may not have been seen by it
      } while (syncAgain)
    } finally { syncing = null }
  })()
  return syncing
}

export async function usage() { try { const e = await navigator.storage?.estimate?.(); return e ? { used: e.usage ?? 0, quota: e.quota ?? 0 } : null } catch { return null } }

/** Downloads in progress, by id: { text, pct, error }. Views listen for `flix-dl` on window; its detail says which episode and
    whether it has just finished (`done`: true once saved, false when it failed or was cancelled). `pct` covers the whole
    save, from the server fetching the episode to the last byte landing on this device, so one ring can show it. */
export const active = new Map()
const aborts = new Map()
/** Stop a download in progress and throw away whatever of it was already written. */
export function cancel(id) { aborts.get(id)?.abort() }
// Anything queued up wanting to know when one download has finished: the season button uses this to start the next episode
const waiters = new Map()
const settle = (id, ok) => { const w = waiters.get(id); if (w) { waiters.delete(id); w(ok) } }
export const whenDone = (id) => new Promise((res) => { if (!active.has(id) || active.get(id).error) return res(false); waiters.set(id, res) })
const emit = (id, done) => window.dispatchEvent(new CustomEvent('flix-dl', { detail: { id, done } }))
const tick = (id, st, name) => {
  if (st) {
    const was = active.get(id)
    // Bytes arrive in tens of thousands of chunks; only a change anyone can see (the whole percentage, the words) is sent on.
    if (was && !st.error && !was.error && was.text === st.text && Math.round(was.pct * 100) === Math.round(st.pct * 100)) { was.pct = st.pct; return }
    active.set(id, { name: name ?? was?.name, ...st }); if (st.error) settle(id, false)
    emit(id, st.error ? false : undefined)
  } else { active.delete(id); settle(id, true); emit(id, true) }
}
/** Take a finished-with entry off the list (a failure shown long enough, or a cancel) without calling it saved. */
const drop = (id) => { active.delete(id); settle(id, false); emit(id, false) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const json = async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `Flix answered ${r.status}`); return d }

/**
 * Save one episode. `watch` asks the server to pick the source and start it (what pressing Play does); then we wait for the server to
 * have the whole file, ask it for a ≤1080p MP4, and stream that into Cache Storage.
 */
/**
 * Saves run two at a time. Each one starts a conversion on the box and streams a GB-sized file into storage, so starting a
 * whole season at once had the box run an ffmpeg per episode while the phone wrote them all in parallel (I15).
 */
const SAVE_SLOTS = 2
let running = 0
const queued = []
const takeSlot = () => (running < SAVE_SLOTS ? (running++, Promise.resolve()) : new Promise((res) => queued.push(res)))
const giveSlot = () => { const next = queued.shift(); if (next) next(); else running-- }

export function start(ep, watch) {
  const id = idOf(ep.seriesId, ep.season, ep.label), name = [ep.seriesName, ep.label].filter(Boolean).join(' · ')
  // A failed one stays on show for a few seconds with "Tap to try again": a tap then starts it again at once.
  if (active.has(id) && !active.get(id).error) return id
  tick(id, { text: 'Waiting to download…', pct: 0 }, name)
  const ac = new AbortController(), signal = ac.signal
  aborts.set(id, ac)
  const run = async () => {
    await takeSlot()
    const c = await open(), made = []
    const put = async (url, res) => { made.push(url); await c.put(url, res) }
    try {
      // Cancelled while it waited for a slot: nothing was asked of the box yet.
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
      navigator.storage?.persist?.().catch(() => {})
      const play = await watch()
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
      const base = `/api/stream/${play.torrentId}/${play.fileIndex}`
      // 1. wait until the server has the whole episode and has made the 1080p copy
      for (;;) {
        const s = await fetch(base + '/offline', { cache: 'no-store', signal }).then(json)
        if (s.state === 'ready') break
        if (s.state === 'error') throw new Error(s.message)
        // Where the server gets the episode from is its own business: here it is one download, from 0 to 100.
        const pct = s.state === 'waiting' ? 0.6 * s.progress : 0.6 + 0.15 * s.progress
        tick(id, { text: `Downloading ${Math.round(pct * 100)}%`, pct })
        await sleep(2000)
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
      }
      // 2. the file itself, written to storage as it arrives
      const res = await fetch(base + '/offline/file', { cache: 'no-store', signal })
      if (!res.ok || !res.body) throw new Error('The server could not send the video.')
      const total = Number(res.headers.get('content-length')) || 0
      let got = 0
      const counter = new TransformStream({ transform(chunk, ctl) {
        got += chunk.byteLength
        const pct = 0.75 + 0.25 * (total ? got / total : 0)
        tick(id, { text: `Downloading ${Math.round(pct * 100)}%`, pct })
        ctl.enqueue(chunk)
      } })
      await put(videoUrl(id), new Response(res.body.pipeThrough(counter), { headers: { 'content-type': res.headers.get('content-type') || 'video/mp4', 'content-length': String(total || '') } }))
      if (total && got !== total) throw new Error('The download was cut off.')
      // 3. the small things: poster, subtitles
      tick(id, { text: 'Downloading 100%', pct: 1 })
      const info = await fetch(base + '/info', { cache: 'no-store' }).then(json).catch(() => null)
      const subs = []
      for (const s of info?.subs ?? []) {
        try {
          const r = await fetch(s.url, { cache: 'no-store' })
          if (!r.ok) continue
          const url = `${P}sub/${id}/${subs.length}.vtt`
          await put(url, new Response(await r.blob(), { headers: { 'content-type': 'text/vtt; charset=utf-8' } }))
          subs.push({ lang: s.lang, label: s.label, forced: s.forced, default: s.default, url })
        } catch { /* a missing subtitle is not worth failing for */ }
      }
      const poster = await fetch(`/api/art/${ep.seriesId}/poster`).catch(() => null)
      if (poster?.ok) await put(imgUrl(id), poster)
      // What was written, as counted on the way in. Reading the saved video back as a blob just to ask its size pulled a
      // gigabyte or more into memory, which a television's WebView may not have.
      const size = got
      await putMeta(c, { id, seriesId: ep.seriesId, season: ep.season, label: ep.label, seriesName: play.seriesName || ep.seriesName, episodeTitle: play.episodeTitle || ep.title || null,
        torrentId: play.torrentId, fileIndex: play.fileIndex, duration: info?.duration ?? null, size, subs, position: 0, savedAt: Date.now() })
      aborts.delete(id)
      forget()
      tick(id, null)
    } catch (e) {
      aborts.delete(id)
      for (const u of made) await c.delete(u).catch(() => {})
      if (signal.aborted) { drop(id); return }
      const full = e?.name === 'QuotaExceededError' || /quota/i.test(e?.message || '')
      tick(id, { text: full ? 'This device is out of space.' : e.message || 'The download failed.', error: true, pct: 0 })
      const shown = active.get(id)
      setTimeout(() => { if (active.get(id) === shown) drop(id) }, 8000) // not a later try that is running or failed since
    } finally { giveSlot() }
  }
  // Held for the whole save, so a sweep in another tab of the app leaves this one's files alone (see sweepOnce).
  if (navigator.locks?.request) navigator.locks.request(lockName(id), run).catch(() => {})
  else run()
  return id
}
