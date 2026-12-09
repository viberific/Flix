/**
 * The web app's own files, sent compressed.
 *
 * Every device loads the app shell (app.js, player.js, style.css, hls.js and the rest) on each open: about 1.3 MB as it
 * sits on disk, and nothing compressed it, so a television on Wi-Fi, a phone on the tailnet and anything behind Umbrel's
 * proxy downloaded all of it, every time it changed. Brotli takes that to about a fifth. The files are compressed once,
 * when first asked for, and kept in memory (a few hundred KB) until the file on disk changes -- so an edit, or a new
 * release, is never answered with the old text.
 *
 * Only GET/HEAD of a known shell file with an Accept-Encoding this can answer is handled here; everything else (and
 * every request from something that does not take br or gzip) falls through to @fastify/static exactly as before.
 */
import { statSync, readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { join, extname } from 'node:path'
import zlib from 'node:zlib'
import type { FastifyInstance } from 'fastify'

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json; charset=utf-8', '.json': 'application/json; charset=utf-8',
}
/**
 * An answer of this many bytes or more is streamed in chunks rather than handed over as one Buffer.
 *
 * `send(Buffer)` writes the whole file in one go, and on this box that crawl is the size of the file: a cold 363 KB
 * app.js took ~50 s and a 78 KB brotli copy ~10 s, while a 116 KB gzip copy of the same file took 7 ms. Sending the
 * body as a stream takes the same bytes in 64 KB pieces and is fast at every size.
 */
export const STREAM_OVER = 48 * 1024
type Packed = { key: string; type: string; br: Buffer; gz: Buffer; tag: string }
const cache = new Map<string, Packed>()

/** The compressed copies of one file, made again only when its size or modification time has changed. */
export function packed(path: string): Packed | null {
  let st
  try { st = statSync(path) } catch { return null }
  if (!st.isFile()) return null
  const key = `${st.size}-${Math.floor(st.mtimeMs)}`
  const hit = cache.get(path)
  if (hit?.key === key) return hit
  const raw = readFileSync(path)
  const br = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
  const gz = zlib.gzipSync(raw, { level: 9 })
  const p = { key, type: TYPES[extname(path)] ?? 'application/octet-stream', br, gz, tag: `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}` }
  cache.set(path, p)
  return p
}

/** Which encoding to answer with: br, else gzip, else none. A q=0 rules one out. */
export function pickEncoding(accept: string | undefined): 'br' | 'gzip' | null {
  const offered = new Map<string, number>()
  for (const part of String(accept ?? '').toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';')
    if (!name) continue
    const q = params.map((s) => /^\s*q=([\d.]+)/.exec(s)?.[1]).find(Boolean)
    offered.set(name.trim(), q === undefined ? 1 : Number(q))
  }
  if ((offered.get('br') ?? 0) > 0) return 'br'
  if ((offered.get('gzip') ?? offered.get('*') ?? 0) > 0) return 'gzip'
  return null
}

/**
 * Serve `files` (URL path -> file on disk) compressed. `/` is the page itself. The cache headers are the ones
 * @fastify/static gives the same files (revalidate every time, by ETag), so the service worker's network-first fetch
 * still sees every update at once.
 */
export function serveShellCompressed(app: FastifyInstance, files: (url: string) => string | null) {
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return
    const url = req.url.split('?')[0]
    const path = files(url)
    if (!path) return
    const enc = pickEncoding(req.headers['accept-encoding'] as string | undefined)
    if (!enc) return
    const p = packed(path)
    if (!p) return
    const body = enc === 'br' ? p.br : p.gz
    const tag = p.tag + '-' + enc + '"'
    reply.header('vary', 'accept-encoding').header('cache-control', 'public, max-age=0').header('etag', tag)
    if (String(req.headers['if-none-match'] ?? '').split(',').some((t) => t.trim() === tag)) return reply.code(304).send()
    reply.type(p.type).header('content-encoding', enc).header('content-length', body.length)
    // Streamed, not sent as one Buffer: see STREAM_OVER (Node drops the body of a HEAD answer itself).
    if (body.length < STREAM_OVER) return reply.send(body)
    return reply.send(Readable.from([body]))
  })
}

/** The shell: the page, the app's own scripts and stylesheet, its manifest and icon, and the vendored hls.js. */
export function shellFiles(root: string) {
  const pub = join(root, 'public'), vendor = join(root, 'node_modules/hls.js/dist')
  return (url: string): string | null => {
    if (url === '/' || url === '/index.html') return join(pub, 'index.html')
    if (/^\/[\w-]+\.(js|css|webmanifest|svg)$/.test(url)) return join(pub, url.slice(1))
    if (/^\/vendor\/hls(\.light)?(\.min)?\.js$/.test(url)) return join(vendor, url.slice('/vendor/'.length))
    return null
  }
}
