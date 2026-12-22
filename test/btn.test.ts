// The BTN v1 client and the catalog's use of it, against a stub that behaves like BTN's own API.
// BTN v1 is JSON-RPC 1.0-shaped: `id` present and non-empty (an empty or absent id makes the
// request a notification, answered with an empty 200), no `jsonrpc` field, auth in `params.key`,
// and `search` is required by getTorrents -- a request without it is refused before dispatch with
// an empty 500. Error replies carry `result: null` beside `error`. See apidocs.broadcasthe.net.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'flix-btn-'))
const PORT = 18891
let stub: Server
let last: any = null
let answer: () => { status: number; body: string } = () => ({ status: 200, body: '{}' })

// env has to be set before the modules are imported: config reads it at import time.
process.env.DB_PATH = ':memory:'
process.env.DATA_DIR = tmp
process.env.BTN_API_KEY = 'testkey'
process.env.BTN_API_URL = `http://127.0.0.1:${PORT}/`

const { getTorrents, btnCall, RateLimitError, btnBudgetLeft, clearBtnPause } = await import('../src/btn/client.ts')
const { searchBtn, syncSeries, storeTorrents } = await import('../src/catalog.ts')

before(async () => {
  stub = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      last = JSON.parse(body)
      const a = answer()
      res.statusCode = a.status
      res.setHeader('content-type', 'application/json')
      res.end(a.body)
    })
  })
  await new Promise<void>((r) => stub.listen(PORT, '127.0.0.1', r))
})

after(() => { stub?.close() })

const ok = (result: unknown) => () => ({ status: 200, body: JSON.stringify({ id: 1, result }) })
const err = (code: number, message: string) => () =>
  ({ status: 200, body: JSON.stringify({ id: 1, result: null, error: { code, message } }) })

test('the request is a v1 envelope: an id, the key in params, no jsonrpc field', async () => {
  answer = ok({ results: '0' })
  await getTorrents({ series: '%Test%' }, 10, 0)
  assert.equal(last.jsonrpc, undefined)
  assert.ok(last.id, 'id must be present and non-empty or BTN answers as a notification')
  assert.equal(last.method, 'getTorrents')
  assert.equal(last.params.key, 'testkey')
  assert.equal(last.params.search.series, '%Test%')
  assert.equal(last.params.results, 10)
  assert.equal(last.params.offset, 0)
})

test('search is always sent, even when there is nothing to filter on', async () => {
  answer = ok({ results: '0' })
  await getTorrents({}, 100, 0)
  assert.deepEqual(last.params.search, {})
})

test('results are clamped to the 1000 BTN allows', async () => {
  answer = ok({ results: '0' })
  await getTorrents({ series: '%T%' }, 5000, 0)
  assert.equal(last.params.results, 1000)
})

test('DownloadURL becomes TorrentLink, and both object and array replies normalize', async () => {
  answer = ok({ results: '2', torrents: { a: { TorrentID: '1', DownloadURL: 'http://x/dl/1?pass=SECRET' }, b: { TorrentID: '2' } } })
  const { torrents } = await getTorrents({ series: '%Test%' }, 10, 0)
  assert.equal(torrents.length, 2)
  assert.equal(torrents[0].TorrentLink, 'http://x/dl/1?pass=SECRET')
  assert.equal(torrents[1].TorrentLink, undefined)

  answer = ok({ results: '1', torrents: [{ TorrentID: '3', DownloadURL: 'http://x/dl/3' }] })
  const arr = await getTorrents({ series: '%Test%' }, 10, 0)
  assert.equal(arr.torrents[0].TorrentLink, 'http://x/dl/3')
})

test('no torrents at all comes back as an empty list, not undefined', async () => {
  answer = ok({ results: '0' })
  const { torrents } = await getTorrents({ series: '%nothing%' }, 10, 0)
  assert.deepEqual(torrents, [])
})

test('every documented error code says something actionable', async () => {
  answer = err(-32001, 'Invalid API Key')
  await assert.rejects(() => getTorrents({ series: '%T%' }, 10, 0), /invalid API key/i)

  answer = err(-32003, 'Account is disabled')
  await assert.rejects(() => getTorrents({ series: '%T%' }, 10, 0), /disabled/i)

  answer = err(-32005, 'HTTPS is required')
  await assert.rejects(() => getTorrents({ series: '%T%' }, 10, 0), /HTTPS/)

  // BTN's own two -32004 messages, verbatim from https://apidocs.broadcasthe.net/v1/ :
  // the address it has never seen (logged as pending) and the one it knows and has denied.
  answer = err(-32004, 'IP address needs authorization - please check your notices on BTN')
  await assert.rejects(() => getTorrents({ series: '%T%' }, 10, 0), (e: any) => /pending/.test(e.message) && !/denied/i.test(e.message))

  answer = err(-32004, 'Unauthorized IP address')
  await assert.rejects(() => getTorrents({ series: '%T%' }, 10, 0), (e: any) => /denied/.test(e.message) && !/pending/.test(e.message))

  // wording BTN has not used before: name both meanings, and do not send the user off to
  // approve an address that may have been refused outright.
  answer = err(-32004, 'something new')
  await assert.rejects(() => getTorrents({ series: '%T%' }, 10, 0), (e: any) => /notices/.test(e.message) && !/then retry/.test(e.message))

  answer = err(-32002, 'Call limit exceeded')
  await assert.rejects(() => getTorrents({ series: '%T%' }, 10, 0), (e: any) => e instanceof RateLimitError)
  clearBtnPause()
})

test('BTN saying its limit is reached stops every call until the pause is over, restarts included', async () => {
  const { db } = await import('../src/db.ts')
  answer = err(-32002, 'Call limit exceeded')
  await assert.rejects(() => getTorrents({ series: '%T%' }, 10, 0), (e: any) => e instanceof RateLimitError)
  last = null
  answer = ok({ results: '0' })
  await assert.rejects(() => getTorrents({ series: '%T%' }, 10, 0), (e: any) => e instanceof RateLimitError)
  assert.equal(last, null, 'nothing was sent while BTN has us paused')
  assert.equal(btnBudgetLeft(), 0, 'the crawler sees no budget either')
  assert.ok((db.prepare('SELECT until_ms FROM btn_pause').get() as any)?.until_ms > Date.now(), 'the pause is written down, so a restart keeps it')
  clearBtnPause()
  await getTorrents({ series: '%T%' }, 10, 0)
  assert.ok(last, 'asked again once the pause is over')
})

test('the hourly budget is counted in the database, so a restart does not hand out a fresh hour', async () => {
  const { db } = await import('../src/db.ts')
  const before = (db.prepare('SELECT COUNT(*) AS n FROM btn_calls').get() as any).n
  answer = ok({ results: '0' })
  await getTorrents({ series: '%T%' }, 10, 0)
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM btn_calls').get() as any).n, before + 1)
})

test('the search hint belongs to getTorrents only, not to every method', async () => {
  answer = () => ({ status: 500, body: '' })
  // Only reachable through btnCall itself: getTorrents always sends search (that is the 0.1.2 fix),
  // so the hint is for a direct caller that skipped the documented required argument.
  await assert.rejects(() => btnCall('getTorrents'), /getTorrents requires a search argument/)
  await assert.rejects(() => getTorrents({}, 10, 0), (e: any) => !/search/.test(e.message))
  await assert.rejects(() => btnCall('getTorrentsUrl', { TorrentID: '1' }), (e: any) => !/search/.test(e.message))
})

test('the catalog wraps its series filter: BTN applies no wildcards of its own', async () => {
  answer = ok({ results: '0' })
  await searchBtn('Test')
  assert.equal(last.params.search.series, '%Test%')

  // the back-catalogue sync, which is the place this was missed
  storeTorrents([{
    GroupName: 'Test Show - S01E01', GroupID: '100', TorrentID: '1', SeriesID: '77', Series: 'Test Show',
    ReleaseName: 'test.720p', Category: 'Episode', Codec: 'H.264', Container: 'MKV', Source: 'WEB-DL',
    Resolution: '720p', Origin: 'P2P', Size: '1000', Time: '1700000000', InfoHash: 'ab'.repeat(20),
  }])
  await syncSeries(77, true)
  assert.equal(last.method, 'getTorrents')
  assert.equal(last.params.search.series, '%Test Show%')
})

test('typing a longer search does not ask BTN again once a shorter one came back complete', async () => {
  last = null
  answer = ok({ results: '0' })
  await searchBtn('Zebr')
  assert.equal(last.params.search.series, '%Zebr%')
  last = null
  await searchBtn('Zebra Crossing')
  assert.equal(last, null)

  // ...but a shorter term that hit the result cap may have missed some, so a longer one is still asked.
  answer = ok({ results: '500' })
  await searchBtn('Qu')
  last = null
  await searchBtn('Quiet')
  assert.equal(last?.params.search.series, '%Quiet%')
})

/** One release row as BTN sends it. */
const row = (o: { id: number; series: number; name: string; group: string; tvdb?: number }) => ({
  GroupName: `${o.name} - ${o.group}`, GroupID: String(o.id), TorrentID: String(o.id), SeriesID: String(o.series), Series: o.name,
  ReleaseName: `rel${o.id}`, Category: 'Episode', Codec: 'H.264', Container: 'MKV', Source: 'WEB-DL', Resolution: '720p', Origin: 'P2P',
  Size: '1000', Time: String(1_700_000_000 + o.id), InfoHash: o.id.toString(16).padStart(40, '0'), ...(o.tvdb ? { TvdbID: String(o.tvdb) } : {}),
})

test('a show is read by its TVDB id, not by every series whose name contains its own', async () => {
  const { db } = await import('../src/db.ts')
  // "House": by name the first pages are other shows' (House Hunters ...), so its own season 1 was never stored.
  storeTorrents([row({ id: 5001, series: 500, name: 'House', group: 'S08E22', tvdb: 73255 })])
  const asked: any[] = []
  answer = () => {
    asked.push(last.params.search)
    if (last.params.search.tvdb === 73255) return ok({ results: '2', torrents: [row({ id: 5002, series: 500, name: 'House', group: 'S01E01', tvdb: 73255 }), row({ id: 5001, series: 500, name: 'House', group: 'S08E22', tvdb: 73255 })] })()
    return ok({ results: '0' })()
  }
  await syncSeries(500, true)
  assert.deepEqual(asked, [{ tvdb: 73255 }], 'one call, by the id')
  assert.ok(db.prepare('SELECT 1 FROM releases WHERE torrent_id = 5002 AND season = 1 AND episode = 1').get(), 'its season 1 is stored')
  assert.ok(db.prepare('SELECT 1 FROM series_sync WHERE series_id = 500').get(), 'and it is marked as read')
})

test('a BTN that ignores the TVDB filter is asked by name instead, and the rows it sent are kept', async () => {
  const { db } = await import('../src/db.ts')
  storeTorrents([row({ id: 5101, series: 510, name: 'Fargo', group: 'S01E01', tvdb: 269613 })])
  const asked: any[] = []
  answer = () => {
    asked.push(last.params.search)
    // The newest uploads of everything: the filter was not applied.
    if (last.params.search.tvdb !== undefined) return ok({ results: '1', torrents: [row({ id: 5199, series: 599, name: 'Other Show', group: 'S02E02', tvdb: 1 })] })()
    return ok({ results: '1', torrents: [row({ id: 5102, series: 510, name: 'Fargo', group: 'S01E02', tvdb: 269613 })] })()
  }
  await syncSeries(510, true)
  assert.deepEqual(asked, [{ tvdb: 269613 }, { series: '%Fargo%' }])
  assert.ok(db.prepare('SELECT 1 FROM releases WHERE torrent_id = 5102').get(), 'the show\'s own rows came by name')
  assert.ok(db.prepare('SELECT 1 FROM releases WHERE torrent_id = 5199').get(), 'and the other show\'s row, already paid for, was kept')
})

test('a read that stops at the page cap does not mark the show as read', async () => {
  const { db } = await import('../src/db.ts')
  storeTorrents([row({ id: 5201, series: 520, name: 'Ho', group: 'S01E01' })])
  let id = 100_000
  answer = () => ok({ results: '9000', torrents: Array.from({ length: 1000 }, () => row({ id: ++id, series: 9999, name: 'Hollyoaks', group: 'S01E01' })) })()
  const r = await syncSeries(520, true)
  assert.equal(r?.complete, false)
  assert.equal(db.prepare('SELECT 1 FROM series_sync WHERE series_id = 520').get(), undefined)
  last = null
  await syncSeries(520) // a page visit: not asked again straight away
  assert.equal(last, null)
})

test('BTN\'s corrections reach releases already stored', async () => {
  const { db } = await import('../src/db.ts')
  storeTorrents([row({ id: 5301, series: 530, name: 'Old Name', group: 'S01E05' })])
  storeTorrents([{ ...row({ id: 5301, series: 531, name: 'New Name', group: 'S01E06', tvdb: 4242 }), ImdbID: 'tt0000042' }])
  const r = db.prepare('SELECT series_id, series, episode, label, tvdb_id, imdb_id FROM releases WHERE torrent_id = 5301').get() as any
  assert.deepEqual({ ...r }, { series_id: 531, series: 'New Name', episode: 6, label: 'S01E06', tvdb_id: 4242, imdb_id: 'tt0000042' })
  // An id BTN stops sending is kept, not wiped.
  storeTorrents([row({ id: 5301, series: 531, name: 'New Name', group: 'S01E06' })])
  assert.equal((db.prepare('SELECT tvdb_id FROM releases WHERE torrent_id = 5301').get() as any).tvdb_id, 4242)
})

test('the crawler refreshes kept shows twice a day and the rest weekly', async () => {
  const { db, now } = await import('../src/db.ts')
  const { crawlOnce } = await import('../src/catalog.ts')
  // Everything already read just now, so only the shows below are due.
  db.prepare('INSERT OR REPLACE INTO series_sync SELECT DISTINCT series_id, ? FROM releases WHERE series_id IS NOT NULL').run(now())
  storeTorrents([row({ id: 5401, series: 540, name: 'Kept', group: 'S01E01' }), row({ id: 5402, series: 541, name: 'Not Kept', group: 'S01E01' }),
    row({ id: 5403, series: 542, name: 'Old', group: 'S01E01' })])
  db.prepare("INSERT INTO users (name, pass_hash, created_at) VALUES ('crawl', 'x', 0)").run()
  const user = (db.prepare("SELECT id FROM users WHERE name = 'crawl'").get() as any).id
  db.prepare('INSERT INTO my_list (user_id, series_id, added_at) VALUES (?, 540, 0)').run(user)
  const set = db.prepare('INSERT OR REPLACE INTO series_sync VALUES (?, ?)')
  set.run(540, now() - 13 * 3600); set.run(541, now() - 13 * 3600); set.run(542, now() - 8 * 86400)
  const read: string[] = []
  answer = () => { read.push(last.params.search.series); return ok({ results: '0' })() }
  assert.equal(await crawlOnce(), true)
  assert.equal(await crawlOnce(), true)
  assert.equal(await crawlOnce(), false, 'a show nobody keeps, read 13 hours ago, waits for its week')
  assert.deepEqual(read, ['%Old%', '%Kept%'])
})

test('a search reads the shows it turned up within the budget, and does not wait on them for long', async () => {
  const { syncSome } = await import('../src/catalog.ts')
  const done: number[] = []
  const t0 = Date.now()
  await syncSome([1, 2], async (id) => { await new Promise((r) => setTimeout(r, id === 1 ? 10 : 400)); done.push(id) }, 100)
  assert.ok(Date.now() - t0 < 350, 'answered before the slow one finished')
  assert.deepEqual(done, [1])
  await new Promise((r) => setTimeout(r, 450))
  assert.deepEqual(done, [1, 2], 'which carried on in the background')
})
