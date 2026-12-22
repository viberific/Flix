// App-shell cache only. API responses and video streams are never cached (auth + huge, partially-downloaded files).
// The one exception is 'flix-downloads': episodes the person chose to save on this device, answered under /_offline/ (see downloads.js).
const CACHE = 'flix-shell-v104'
// Every module /app.js imports is here: one left out (playclock.js was) is not in the cache until a later online visit
// happens to fetch it, and without it the app does not start at all when the server cannot be reached.
const SHELL = ['/', '/app.js', '/player.js', '/downloads.js', '/playclock.js', '/nativevideo.js', '/style.css', '/icon.svg', '/icon-192.png', '/apple-touch-icon.png', '/manifest.webmanifest', '/vendor/hls.min.js']
/** How long a page load waits for the server before it is answered from the cache instead (when the cache has the file). */
const NET_WAIT_MS = 3000

/** Flix's own answer for this path, and not Umbrel's sign-in page that a lapsed session redirects to: keeping that would
    serve the login page as the app. */
const clean = (res, pathname) => res.ok && !res.redirected && res.type === 'basic' && new URL(res.url).pathname === pathname

self.addEventListener('install', (e) => {
  // One missing file must not stop the worker installing (addAll is all-or-nothing, and an app with no worker can't be installed).
  // But a file this version could not fetch (the box restarting, Umbrel's session lapsed) is taken from the cache of the
  // version before: activating deletes that cache, and with it went the only copy, so the app could not start offline
  // (and saved episodes could not be opened) until it had been online again.
  e.waitUntil((async () => {
    const c = await caches.open(CACHE)
    await Promise.all(SHELL.map(async (u) => {
      try {
        const res = await fetch(u, { cache: 'no-cache' })
        if (clean(res, u)) return await c.put(u, res)
      } catch { /* the copy kept before is used instead */ }
      const old = await caches.match(u).catch(() => null)
      if (old) await c.put(u, old).catch(() => {})
    }))
    await self.skipWaiting()
  })())
})
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== 'flix-downloads').map((k) => caches.delete(k)))).then(() => self.clients.claim()))
})

/** The saved episode last read for a byte range. A video element asks for range after range of one file, and reading its
    blob again for each could mean loading the whole 1-2 GB file every time on some engines. */
let lastBlob = null
/** A saved episode with byte ranges, which the video element needs for seeking and which the Cache API does not do by itself. */
async function offline(req) {
  const hit = await (await caches.open('flix-downloads')).match(req.url)
  if (!hit) { lastBlob = null; return new Response('Not saved on this device', { status: 404 }) }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '')
  if (!range) return hit
  // The same file only while it is the same size and kind: one deleted and saved again is read afresh.
  const tag = `${hit.headers.get('content-length') ?? ''}|${hit.headers.get('content-type') ?? ''}`
  let blob
  if (lastBlob?.url === req.url && lastBlob.tag === tag) blob = lastBlob.blob
  else { blob = await hit.blob(); lastBlob = { url: req.url, tag, blob } }
  const size = blob.size
  let start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1])
  const end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(size - 1, Number(range[2]))
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } })
  return new Response(blob.slice(start, end + 1), { status: 206, headers: { 'content-type': hit.headers.get('content-type') || 'video/mp4', 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1), 'accept-ranges': 'bytes' } })
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (url.origin === location.origin && url.pathname.startsWith('/_offline/')) { if (e.request.method === 'GET') e.respondWith(offline(e.request)); return }
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return
  // Network first so updates show up, the cache when offline. A slow box no longer holds the app up when a copy is in hand:
  // after NET_WAIT_MS the cached copy answers, and the network's answer, when it does come, is kept for next time.
  const net = fetch(e.request).then((res) => ({ res, copy: clean(res, url.pathname) ? res.clone() : null }))
  // The cache write is part of the event's work (waitUntil), so the worker is not stopped before it is done.
  e.waitUntil(net.then(({ copy }) => copy && caches.open(CACHE).then((c) => c.put(e.request, copy))).catch(() => {}))
  e.respondWith(new Promise((answer) => {
    let done = false
    const give = (r) => { if (!done) { done = true; answer(r) } }
    const slow = setTimeout(() => caches.match(e.request).then((r) => { if (r) give(r) }, () => {}), NET_WAIT_MS)
    net.then(({ res }) => { clearTimeout(slow); give(res) }, () => {
      clearTimeout(slow)
      caches.match(e.request).then((r) => r || caches.match('/')).then((r) => give(r || Response.error()), () => give(Response.error()))
    })
  }))
})
