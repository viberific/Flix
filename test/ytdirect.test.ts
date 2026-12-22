// The TV's trailers are YouTube's MP4 passed through the box (ytdirect.ts). One long download from YouTube's servers was cut
// off partway, and the trailer stopped in the middle with it; a link YouTube no longer honours left it never starting. Here a
// fake video host cuts every response off after 300 KB and refuses the first link it handed out, and the trailer still
// arrives whole: asked for in pieces, each retried, the link worked out afresh, and kept on the box for next time.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-yt-'))
process.env.DATA_DIR = dir
process.env.DB_PATH = ':memory:'
const FILE = Buffer.alloc(5 * 1024 * 1024 + 12345)
for (let i = 0; i < FILE.length; i++) FILE[i] = (i * 7 + (i >> 9)) & 255

let server: Server, base = '', resolves = 0
const CUT = 300 * 1024
before(async () => {
  server = createServer((req, res) => {
    // The first link it hands out is refused, as YouTube refuses one that has gone stale.
    if (req.url?.includes('gen=1')) { res.writeHead(403); return res.end() }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
    const a = m ? Number(m[1]) : 0, b = m && m[2] ? Math.min(FILE.length - 1, Number(m[2])) : FILE.length - 1
    res.writeHead(m ? 206 : 200, { 'content-length': String(b - a + 1), ...(m ? { 'content-range': `bytes ${a}-${b}/${FILE.length}` } : {}) })
    // Anything over 300 KB is cut off partway, the way a long download from YouTube's servers was.
    const end = Math.min(b + 1, a + CUT)
    if (end <= b) res.write(FILE.subarray(a, end), () => setTimeout(() => res.destroy(), 20)); else res.end(FILE.subarray(a, end))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as any).port}`
  // A stand-in yt-dlp: it says where the file is, a new link each time it is asked.
  const fake = join(dir, 'yt-dlp')
  writeFileSync(fake, `#!/bin/sh\nn=$(cat ${dir}/n 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${dir}/n\necho '{"url":"${base.replace('http', 'https')}/v?gen='$n'&expire=9999999999","ext":"mp4","http_headers":{}}'\n`)
  chmodSync(fake, 0o755)
  process.env.YTDLP_PATH = fake
})
after(() => server?.close())

test('a trailer cut off partway by the video host still arrives whole, piece by piece, and is kept on the box', async () => {
  // The fake host is plain http; the real links are https. Fetch is pointed back at it.
  const real = globalThis.fetch
  globalThis.fetch = ((u: any, o: any) => real(String(u).replace(/^https:/, 'http:'), o)) as any
  try {
    const { trailerHead, trailerBytes, keepTrailer, keptTrailer } = await import('../src/ytdirect.ts')
    const id = 'abcdefghijk'
    const head = await trailerHead(id)
    assert.equal(head.total, FILE.length)
    const chunks: Buffer[] = []
    for await (const c of trailerBytes(id, 0, FILE.length - 1, head.first, new AbortController().signal)) chunks.push(c as Buffer)
    assert.ok(Buffer.concat(chunks).equals(FILE), 'every byte, in order, though each answer was cut off at 300 KB')
    // From the middle, as a <video> asks after a seek.
    const mid: Buffer[] = []
    for await (const c of trailerBytes(id, 3_000_000, 3_999_999, null, new AbortController().signal)) mid.push(c as Buffer)
    assert.ok(Buffer.concat(mid).equals(FILE.subarray(3_000_000, 4_000_000)))
    await keepTrailer(id)
    const kept = keptTrailer(id)
    assert.ok(kept, 'kept on the box')
    assert.ok(readFileSync(kept!.path).equals(FILE))
    assert.ok(Number(readFileSync(join(dir, 'n'), 'utf8')) >= 2, 'the refused link was worked out again')
  } finally { globalThis.fetch = real; void resolves }
})

test('a disk with no room left for a trailer is a trailer not kept, not a server gone down', { skip: process.platform !== 'linux' }, async () => {
  const real = globalThis.fetch
  globalThis.fetch = ((u: any, o: any) => real(String(u).replace(/^https:/, 'http:'), o)) as any
  try {
    const { keepTrailer, keptTrailer, trailerState } = await import('../src/ytdirect.ts')
    // /dev/full answers every write with "no space left on device".
    const id = 'fulldisk000', part = join(dir, 'trailers', `${id}.hd.mp4.part`)
    mkdirSync(join(dir, 'trailers'), { recursive: true })
    symlinkSync('/dev/full', part)
    await keepTrailer(id)
    assert.equal(keptTrailer(id), null)
    assert.match(trailerState.keepError?.message ?? '', /ENOSPC|no space/i)
    assert.ok(!existsSync(part), 'and nothing is left lying about')
  } finally { globalThis.fetch = real }
})
