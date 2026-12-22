/**
 * The web app's own files, sent compressed.
 *
 * Every device loads the app shell (app.js, player.js, style.css, hls.js and the rest) on each open: about 1.3 MB as it
 * sits on disk, and nothing compressed it, so a television on Wi-Fi, a phone on the tailnet and anything behind Umbrel's
 * proxy downloaded all of it, every time it changed. Brotli takes that to about a fifth. The files are compressed once,
 * in the background as the server starts (and again when one changes), and kept in memory (a few hundred KB) until the
 * file on disk changes -- so an edit, or a new release, is never answered with the old text. Compressing runs on the
 * thread pool: done on the event loop it took 45 ms and more per file, with every stream waiting behind it.
 *
 * The stylesheet's comments are taken out on the way (stripCssComments): about a quarter of the file, and no device
 * needs them.
 *
 * Only GET/HEAD of a known shell file with an Accept-Encoding this can answer is handled here; everything else (and
 * every request from something that does not take br or gzip) falls through to @fastify/static exactly as before.
 */
import { readFile, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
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
const making = new Map<string, { key: string; p: Promise<Packed> }>()
const brotli = promisify(zlib.brotliCompress), gzip = promisify(zlib.gzip)

/**
 * A stylesheet without its comments. Strings and url(...) are copied as they are, so a slash-star inside one stays. A
 * comment is only taken out where something on one side of it already separates what it sat between (whitespace, a brace,
 * a semicolon or a comma): CSS reads a comment as nothing at all, so `1px/ * * /solid` is two tokens that would become one
 * if the comment simply went. Such a comment is left in.
 */
export function stripCssComments(css: string): string {
  let out = ''
  let i = 0
  const n = css.length
  const sep = (c: string | undefined) => c === undefined || /[\s{};,]/.test(c)
  while (i < n) {
    const c = css[i]
    if (c === '"' || c === "'") { // a string, to its closing quote (a backslash escapes the next character)
      let j = i + 1
      while (j < n && css[j] !== c && css[j] !== '\n') j += css[j] === '\\' ? 2 : 1
      out += css.slice(i, j + 1); i = j + 1; continue
    }
    if ((c === 'u' || c === 'U') && /^url\(\s*[^'"\s]/i.test(css.slice(i, i + 40))) { // an unquoted url(...)
      const j = css.indexOf(')', i)
      const end = j < 0 ? n : j + 1
      out += css.slice(i, end); i = end; continue
    }
    if (c === '/' && css[i + 1] === '*') {
      const j = css.indexOf('*/', i + 2)
      const end = j < 0 ? n : j + 2
      if (sep(out[out.length - 1]) || sep(css[end])) { i = end; continue }
      out += css.slice(i, end); i = end; continue
    }
    out += c; i++
  }
  // Lines left empty by a comment that sat on its own go too.
  return out.replace(/\n[ \t]*(?=\n)/g, '')
}

async function make(path: string, key: string, size: number, mtimeMs: number): Promise<Packed> {
  let raw = await readFile(path)
  if (extname(path) === '.css') raw = Buffer.from(stripCssComments(raw.toString('utf8')))
  const [br, gz] = await Promise.all([
    brotli(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
    gzip(raw, { level: 9 }),
  ])
  return { key, type: TYPES[extname(path)] ?? 'application/octet-stream', br, gz, tag: `W/"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}` }
}

/** The compressed copies of one file, made again only when its size or modification time has changed. Null for no file. */
export async function packed(path: string): Promise<Packed | null> {
  let st
  try { st = await stat(path) } catch { return null }
  if (!st.isFile()) return null
  const key = `${st.size}-${Math.floor(st.mtimeMs)}`
  const hit = cache.get(path)
  if (hit?.key === key) return hit
  // Requests that come in while a copy is being made wait for that one copy.
  let m = making.get(path)
  if (m?.key !== key) {
    const p = make(path, key, st.size, st.mtimeMs).then((x) => { cache.set(path, x); return x })
      .finally(() => { if (making.get(path)?.p === p) making.delete(path) })
    m = { key, p }
    making.set(path, m)
  }
  return m.p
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
export function serveShellCompressed(app: FastifyInstance, files: (url: string) => string | null, warm: string[] = []) {
  // Made now, in the background, so the first device to open the app after a start does not wait for them.
  for (const url of warm) { const path = files(url); if (path) void packed(path).catch(() => {}) }
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return
    const url = req.url.split('?')[0]
    const path = files(url)
    if (!path) return
    const enc = pickEncoding(req.headers['accept-encoding'] as string | undefined)
    if (!enc) return
    const p = await packed(path).catch(() => null)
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

/** What every device loads first (the service worker's own list): compressed as the server starts. */
export const SHELL_URLS = ['/', '/app.js', '/player.js', '/downloads.js', '/playclock.js', '/nativevideo.js', '/style.css', '/icon.svg', '/manifest.webmanifest', '/vendor/hls.min.js']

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
