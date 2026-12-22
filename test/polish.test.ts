// The polish pass: the web app's files sent compressed, and errors that reach the family said in words.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, utimesSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import Fastify from 'fastify'
import { packed, pickEncoding, serveShellCompressed, shellFiles, stripCssComments } from '../src/shellzip.ts'

test('the encoding answered is br, else gzip, else none; q=0 rules one out', () => {
  assert.equal(pickEncoding('gzip, deflate, br'), 'br')
  assert.equal(pickEncoding('gzip;q=1.0, br;q=0'), 'gzip')
  assert.equal(pickEncoding('deflate'), null)
  assert.equal(pickEncoding(undefined), null)
  assert.equal(pickEncoding('*'), 'gzip')
})

test('a compressed copy is made again when the file on disk changes, never served stale', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flix-zip-'))
  const f = join(dir, 'a.js')
  writeFileSync(f, 'console.log(1)\n'.repeat(200))
  const one = (await packed(f))!
  assert.equal(zlib.brotliDecompressSync(one.br).toString(), readFileSync(f, 'utf8'))
  assert.equal(await packed(f), one, 'unchanged file: the same copy')
  const [x, y] = await Promise.all([packed(f), packed(f)])
  assert.equal(x, y, 'two asking at once share one copy')
  writeFileSync(f, 'console.log(2)\n'.repeat(300))
  utimesSync(f, new Date(), new Date(Date.now() + 5000))
  const two = (await packed(f))!
  assert.notEqual(two.tag, one.tag)
  assert.equal(zlib.gunzipSync(two.gz).toString(), readFileSync(f, 'utf8'))
})

test('the stylesheet loses its comments, but never one inside a string or url(), nor one that keeps two tokens apart', () => {
  const css = '/* header */\n.a { color: red; } /* why */\n.b { content: "/* not a comment */"; background: url(/x/*.png); }\n.c{margin:1px/**/solid}\n'
  assert.equal(stripCssComments(css), '\n.a { color: red; } \n.b { content: "/* not a comment */"; background: url(/x/*.png); }\n.c{margin:1px/**/solid}\n')
  assert.equal(stripCssComments("a { content: 'it\\'s /* x */' }"), "a { content: 'it\\'s /* x */' }", 'an escaped quote does not end the string')
  assert.equal(stripCssComments('a {}\n/* one\n   two */\nb {}\n'), 'a {}\nb {}\n', 'a comment on lines of its own leaves no gap')
})

test('the stylesheet served compressed is the file without comments, and every rule is still there', async () => {
  const root = new URL('..', import.meta.url).pathname
  const raw = readFileSync(join(root, 'public/style.css'), 'utf8')
  const p = (await packed(join(root, 'public/style.css')))!
  const sent = zlib.gunzipSync(p.gz).toString()
  assert.ok(sent.length < raw.length * 0.85, `comments taken out (${raw.length} -> ${sent.length})`)
  assert.ok(!/\/\*[\s\S]*?\*\//.test(sent.replace(/"[^"\n]*"|'[^'\n]*'|url\([^)]*\)/g, '').replace(/\S\/\*[\s\S]*?\*\/\S/g, '')), 'no comment left but ones that keep tokens apart')
  const braces = (t: string) => (t.replace(/\/\*[\s\S]*?\*\//g, '').match(/[{}]/g) ?? []).length
  assert.equal(braces(sent), braces(raw), 'the same rules')
})

test('the shell goes out compressed with an ETag that revalidates, and only the shell', async () => {
  const app = Fastify()
  const root = new URL('..', import.meta.url).pathname
  serveShellCompressed(app, shellFiles(root))
  app.get('/*', async () => 'static')
  const res = await app.inject({ url: '/player.js', headers: { 'accept-encoding': 'br' } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-encoding'], 'br')
  assert.equal(res.headers.vary, 'accept-encoding')
  assert.equal(zlib.brotliDecompressSync(res.rawPayload).toString(), readFileSync(join(root, 'public/player.js'), 'utf8'))
  const again = await app.inject({ url: '/player.js', headers: { 'accept-encoding': 'br', 'if-none-match': String(res.headers.etag) } })
  assert.equal(again.statusCode, 304)
  // Something that takes no compression, an API call and a path outside the shell all fall through untouched.
  assert.equal((await app.inject({ url: '/player.js' })).body, 'static')
  assert.equal((await app.inject({ url: '/api/me', headers: { 'accept-encoding': 'br' } })).body, 'static')
  assert.equal((await app.inject({ url: '/../package.json', headers: { 'accept-encoding': 'br' } })).body, 'static')
  assert.equal(shellFiles(root)('/sub/../../x.js'), null, 'no path outside public/ is ever mapped')
  await app.close()
})

// friendly() lives in the browser code; lifted out of public/player.js and run here, as the other player tests do.
const player = readFileSync(new URL('../public/player.js', import.meta.url), 'utf8')
const from = player.indexOf('function friendly('), to = player.indexOf('\n', player.indexOf('const looksTechnical'))
const friendly = new Function(`${player.slice(from, to)}; return friendly`)() as (m: string, onDisk?: boolean) => string

test('a machine\'s error text never reaches the family as it is', () => {
  for (const raw of ['fetch failed', 'TypeError: x is undefined', 'qBittorrent /api/v2/torrents/add -> HTTP 500', 'ECONNRESET', 'PIPELINE_ERROR_DECODE'])
    assert.doesNotMatch(friendly(raw), /fetch failed|HTTP|ECONN|PIPELINE|TypeError/, raw)
  assert.match(friendly('qBittorrent is not answering (ECONNREFUSED)'), /download engine isn’t answering/)
  // A sentence the server wrote for people is kept, and ends like one.
  assert.equal(friendly('That episode is not available'), 'That episode is not available.')
  assert.equal(friendly('There is no other source for this episode.', true), 'There is no other source for this episode.')
})
