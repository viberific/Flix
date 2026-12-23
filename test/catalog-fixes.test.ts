// Fixes to the catalog, its metadata and its artwork (the bug report's B10-B12, B49-B53, B102-B105, I19-I23): each test is
// the case that went wrong, against a stub that stands in for TMDB, TVmaze, OMDb and Wikipedia. Nothing here goes out.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, writeFileSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-catalog-fixes-'))
let server: Server
let base = ''
/** What the stub answers; each test sets its own. */
let route: (u: URL, res: ServerResponse, req: IncomingMessage) => void = (_u, res) => { res.writeHead(404); res.end('{}') }
const asked: string[] = []
const json = (res: ServerResponse, v: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)) }

server = createServer((req, res) => { const u = new URL(req.url ?? '/', 'http://x'); asked.push(u.pathname + u.search); route(u, res, req) })
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
base = `http://127.0.0.1:${(server.address() as any).port}`
Object.assign(process.env, {
  DB_PATH: ':memory:', DATA_DIR: dir, DOWNLOAD_DIR: join(dir, 'downloads'), TMDB_API_KEY: '', TMDB_API_URL: `${base}/tmdb`, TMDB_IMAGE_URL: `${base}/img`,
  TVMAZE_URL: `${base}/tvmaze`, OMDB_API_URL: `${base}/omdb`, OMDB_API_KEY: '', WIKI_URL: `${base}/wiki`, WIKIDATA_URL: '', FANART_API_KEY: '',
  YOUTUBE_SEARCH_URL: '', YOUTUBE_OEMBED_URL: '', ART_ALLOW_PRIVATE_HOSTS: 'true',
})

const { db, now } = await import('../src/db.ts')
const { config } = await import('../src/config.ts')
const { isVideo, parseEpisodeTag } = await import('../src/btn/parse.ts')
const { isPrivateIp, getArt, pruneArtCache } = await import('../src/art.ts')
const { episodesFromWikitext, wikiEpisodes } = await import('../src/wikiepisodes.ts')
const { ensureNet } = await import('../src/networks.ts')
const seasons = await import('../src/seasons.ts')
before(() => {})
after(() => new Promise<void>((done) => server.close(() => done())))

let tid = 1
function addRelease(seriesId: number, o: { name?: string; tvdb?: number | null; imdb?: string | null; season?: number; episode?: number } = {}) {
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, tvdb_id, imdb_id, group_name, season, episode, label, is_pack, resolution, codec, seeders, time, info_hash, fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,0,'1080p','H.264',5,?,?,?)`).run(tid, seriesId, o.name ?? `Show ${seriesId}`, o.tvdb ?? null, o.imdb ?? null, 'G',
    o.season ?? 1, o.episode ?? 1, `S01E0${o.episode ?? 1}`, now(), `hash${tid++}`, now())
}
const net = (id: number) => db.prepare('SELECT lang, season_counts, fetched_at FROM series_net WHERE series_id = ?').get(id) as any

test('sample clips are not episodes, however the pack files them (B53)', () => {
  for (const n of ['Sample/show.s01e01.sample.mkv', 'show.s01e01-sample.mkv', 'Show.S01/Samples/show.s01e01.mkv', 'sample-show.s01e01.mkv', 'show.s01e01.SAMPLE.mp4'])
    assert.equal(isVideo(n), false, n)
  for (const n of ['Show.S01/show.s01e01.mkv', 'Show.Sampler.S01E01.mkv', 'show.s01e01.mkv']) assert.equal(isVideo(n), true, n)
})

test('the 2x05 form is read in dot-separated names, but not out of a number with a decimal point (B103)', () => {
  assert.deepEqual(parseEpisodeTag('Show.2x05.HDTV.XviD.avi'), { season: 2, episode: 5, episodeEnd: 5 })
  assert.deepEqual(parseEpisodeTag('Show 1x01'), { season: 1, episode: 1, episodeEnd: 1 })
  assert.equal(parseEpisodeTag('Show.DD5.1x264'), null)
  assert.equal(parseEpisodeTag('Show.1920x1080.mkv'), null)
})

test('artwork is never fetched from the private ranges that were missed (B104)', () => {
  for (const ip of ['fec0::1', '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', '2002:c0a8:0101::1', '2002:7f00:1::', '198.18.0.1', '198.19.255.255',
    '::ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1', '::', '::127.0.0.1', 'ff02::1', 'not an address'])
    assert.equal(isPrivateIp(ip), true, ip)
  for (const ip of ['64:ff9b::808:808', '2002:0808:0808::1', '2606:4700::1111', '198.20.0.1', '8.8.8.8'])
    assert.equal(isPrivateIp(ip), false, ip)
})

test('Wikipedia: specials are not counted in the season before them, and only the show\'s own list is read (B105)', async () => {
  const page = `== Series overview ==
=== Season 1 (2004) ===
{{Episode list |EpisodeNumber=1 |EpisodeNumber2=1 |Title="Pilot" |ShortSummary=The survivors of a plane crash on a strange island start to work together.}}
=== Season 2 ===
{{Episode list |EpisodeNumber=2 |EpisodeNumber2=1 |Title="Man of Science" |ShortSummary=A hatch is opened and what is inside is not what anyone had expected at all.}}
=== Specials ===
{{Episode list |EpisodeNumber=S1 |EpisodeNumber2=1 |Title="Lost: Missing Pieces" |ShortSummary=Short clips made for phones that fill in a few gaps of the story.}}
`
  const eps = episodesFromWikitext(page)
  assert.deepEqual(eps.map((e) => [e.season, e.episode, e.name]), [[1, 1, 'Pilot'], [2, 1, 'Man of Science']])
  // A page with no season headings is still one season.
  assert.equal(episodesFromWikitext(`== Episodes ==\n{{Episode list |EpisodeNumber=1 |Title="One" }}`)[0]?.season, 1)

  route = (u, res) => {
    if (u.searchParams.get('list') === 'search') return json(res, { query: { search: [{ title: 'List of Lost Girl episodes' }, { title: 'List of Lost (TV series) episodes' }] } })
    return json(res, { query: { pages: [{ revisions: [{ slots: { main: { content: u.searchParams.get('titles') === 'List of Lost (TV series) episodes' ? page : '' } } }] }] } })
  }
  assert.equal((await wikiEpisodes('Lost')).length, 2, '"Lost" reads its own list, not Lost Girl\'s')
  route = (_u, res) => json(res, { query: { search: [{ title: 'List of Lost Girl episodes' }] } })
  assert.deepEqual(await wikiEpisodes('Lost'), [])
})

test('a TMDB error falls through to TVmaze instead of keeping every new show off the list (B10)', async () => {
  addRelease(100, { tvdb: 1000 })
  config.tmdb.apiKey = 'bad'
  try {
    route = (u, res) => {
      if (u.pathname.startsWith('/tmdb/')) return json(res, { status_message: 'Invalid API key' }, 401)
      if (u.pathname === '/tvmaze/lookup/shows') return json(res, { id: 10, language: 'English', status: 'Ended' })
      if (u.pathname === '/tvmaze/shows/10/seasons') return json(res, [{ number: 1, episodeOrder: 8 }])
      json(res, {}, 404)
    }
    await ensureNet(100)
    const r = net(100)
    assert.equal(r?.lang, 'english')
    assert.deepEqual(JSON.parse(r.season_counts), { 1: 8 })
    assert.ok(r.fetched_at < now() - 13 * 86400, 'TMDB failed: kept, but read again within the hour rather than in two weeks')
  } finally { config.tmdb.apiKey = '' }
})

test('a TVmaze that fails is not stored as "no language, no season lengths" (B11)', async () => {
  addRelease(101, { tvdb: 1010 })
  let calls = 0
  route = (_u, res) => { calls++; res.writeHead(500); res.end('down') }
  await ensureNet(101)
  assert.equal(net(101), undefined, 'nothing was written, so the show is read again later')
  // TVmaze answering that it does not know the show is an answer: that is stored.
  addRelease(102, { tvdb: 1020 })
  route = (_u, res) => json(res, {}, 404)
  await ensureNet(102)
  assert.ok(net(102), 'an honest "not found" is written down')
  assert.ok(calls >= 1)
})

test('without TMDB, a season still airing counts the episodes aired so far (B50)', async () => {
  addRelease(103, { tvdb: 1030 })
  route = (u, res) => {
    if (u.pathname === '/tvmaze/lookup/shows') return json(res, { id: 13, language: 'English', status: 'Running', _links: { previousepisode: { href: 'https://api.tvmaze.com/episodes/555' } } })
    if (u.pathname === '/tvmaze/shows/13/seasons') return json(res, [{ number: 1, episodeOrder: 10 }])
    if (u.pathname === '/tvmaze/episodes/555') return json(res, { season: 1, number: 4 })
    json(res, {}, 404)
  }
  await ensureNet(103)
  assert.deepEqual(JSON.parse(net(103).season_counts), { 1: 4 })
})

test('ratings: OMDb is asked for a series, and a name match never sets the age rating (B12)', async () => {
  const r = await import('../src/ratings.ts')
  config.omdb.apiKey = 'k'
  try {
    const omdb: string[] = []
    route = (u, res) => {
      if (u.pathname === '/omdb' || u.pathname === '/omdb/') { omdb.push(u.search); return json(res, { Response: 'True', Rated: 'PG', imdbRating: '6.1', imdbID: 'tt9' }) }
      if (u.pathname === '/tvmaze/singlesearch/shows') return json(res, { rating: { average: 5 }, externals: { imdb: 'tt0000777' } })
      json(res, {}, 404)
    }
    addRelease(110, { name: 'Shared Name' })
    r.queueRating(110, true)
    await new Promise((d) => setTimeout(d, 400))
    assert.ok(omdb.every((q) => !/[?&]t=/.test(q) || /type=series/.test(q)), `every title lookup asks for a series: ${omdb.join(' ')}`)
    const m = db.prepare('SELECT rating, imdb_score, imdb_id FROM series_meta WHERE series_id = 110').get() as any
    assert.equal(m?.rating, 'Unrated', 'a show found only by its name is not given that title\'s certificate')
    assert.equal(m?.imdb_score, 6.1, 'its score is still shown')
    assert.equal(m?.imdb_id, null, 'and the id a name search turned up is not kept as the show\'s own')
  } finally { config.omdb.apiKey = '' }
})

/** A show the listing takes: synced, read, English, season 1 whole. */
function listableShow(id: number) {
  addRelease(id)
  db.prepare('INSERT OR REPLACE INTO series_sync VALUES (?,?)').run(id, now())
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, fetched_at, lang, season_counts, ver) VALUES (?,?,?,?,?)`).run(id, now(), 'en', '{"1":1}', seasons.NET_VER)
}

test('the ratings backlog asks about listed shows before the rest (I20)', async () => {
  const r = await import('../src/ratings.ts')
  config.omdb.apiKey = 'k'
  try {
    addRelease(120) // never listed
    listableShow(121)
    seasons.catalogChanged()
    const ids = r.nextRatingCandidates(500).map((c) => c.id)
    assert.ok(ids.indexOf(121) >= 0 && ids.indexOf(121) < ids.indexOf(120), `listed first: ${ids.join(',')}`)
  } finally { config.omdb.apiKey = '' }
})

test('the listing patches past 200 changed shows instead of scanning everything, and keeps no endless change log (I19)', () => {
  listableShow(130)
  seasons.catalogChanged(); seasons.listable()
  // A long idle stretch of crawling: hundreds of shows named one change at a time.
  for (let i = 0; i < 300; i++) seasons.catalogChanged([5000 + i])
  db.prepare('UPDATE series_net SET lang = ? WHERE series_id = 130').run('fr')
  seasons.catalogChanged([130])
  assert.equal(seasons.changedSince(seasons.catalogVersion() - 301), null, 'past the default cap, as before')
  assert.equal(seasons.listable().has(130), false, 'the named show was worked out again on the patch path')
  db.prepare('UPDATE series_net SET lang = ? WHERE series_id = 130').run('en')
  seasons.catalogChanged([130])
  assert.equal(seasons.listable().has(130), true)
  const v = seasons.catalogVersion()
  for (let i = 0; i < 25_000; i++) seasons.catalogChanged([100_000 + i])
  assert.equal(seasons.changedSince(v, Infinity), null, 'records dropped past the cap make an older cache start again in full')
  assert.equal(seasons.changedSince(seasons.catalogVersion() - 1, Infinity)?.size, 1)
})

test('switching copy-only mode redoes the listings at once (B49)', async () => {
  const { setTranscodeMode } = await import('../src/settings.ts')
  config.transcode.mode = 'auto'
  const v = seasons.catalogVersion()
  setTranscodeMode('off')
  assert.ok(seasons.changedSince(v) === null, 'a change naming no shows: every cached listing starts again')
  const w = seasons.catalogVersion()
  setTranscodeMode('off')
  assert.equal(seasons.catalogVersion(), w, 'saving the same mode again changes nothing')
  setTranscodeMode('auto')
})

test('a TMDB failure keeps a show\'s summary and cast instead of wiping them for two weeks (B51)', async () => {
  const { queueDetails, getDetails } = await import('../src/details.ts')
  addRelease(140, { tvdb: 1400 })
  db.prepare(`INSERT OR REPLACE INTO series_details (series_id, overview, cast_json, trailer, year, fetched_at, trailers, clips, v) VALUES (140, 'A summary.', '[{"name":"Someone","role":"X","photo":null}]', null, 2020, 0, '[]', '[]', 0)`).run()
  config.tmdb.apiKey = 'k'
  try {
    route = (u, res) => { if (u.pathname.startsWith('/tmdb/')) return json(res, {}, 503); json(res, {}, 404) }
    await queueDetails(140)
    const d = getDetails(140)
    assert.equal(d?.overview, 'A summary.')
    assert.equal(d?.cast.length, 1)
    const at = (db.prepare('SELECT fetched_at FROM series_details WHERE series_id = 140').get() as any).fetched_at
    assert.ok(at < now() - 13 * 86400, 'and it is asked about again within hours')
  } finally { config.tmdb.apiKey = '' }
})

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200)])

test('an artwork lookup during an outage keeps the addresses it had (B52), and found art is kept for weeks (I22)', async () => {
  addRelease(150, { tvdb: 1500 })
  config.tmdb.apiKey = 'k'
  try {
    let down = false
    route = (u, res) => {
      if (down) { res.writeHead(503); return res.end() }
      if (u.pathname === '/tmdb/find/1500') return json(res, { tv_results: [{ id: 15, poster_path: '/p.jpg', backdrop_path: '/b.jpg' }] })
      if (u.pathname === '/tmdb/tv/15/images') return json(res, { logos: [], backdrops: [] })
      if (u.pathname.startsWith('/img/')) { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(JPEG) }
      json(res, {}, 404)
    }
    assert.ok(await getArt(150, 'poster'))
    const row = () => db.prepare('SELECT poster, banner, fetched_at, retry_at FROM art_fallback WHERE series_id = 150').get() as any
    assert.match(row().poster, /\/p\.jpg$/)
    // When each kind was looked up, moved back in time.
    const age = (s: number) => {
      const k = JSON.parse((db.prepare('SELECT kinds FROM art_fallback WHERE series_id = 150').get() as any).kinds)
      for (const x of Object.values(k) as any[]) x.at = now() - s
      db.prepare('UPDATE art_fallback SET kinds = ? WHERE series_id = 150').run(JSON.stringify(k))
    }
    // Two days on, the poster is still fresh: found art is not looked up again daily.
    age(2 * 86400)
    const before = asked.length
    await getArt(150, 'poster')
    assert.ok(!asked.slice(before).some((a) => a.startsWith('/tmdb/')), 'no lookup for a poster that was found')
    // A month on, during an outage: the lookup fails, and the record stays as it was.
    age(40 * 86400)
    down = true
    await getArt(150, 'poster')
    assert.match(row().poster, /\/p\.jpg$/, 'the poster address survived the outage')
    assert.ok(row().retry_at > now(), 'and it is tried again soon')
  } finally { config.tmdb.apiKey = '' }
})

test('an artwork lookup asks only the sources that can supply the kind asked for (I22)', async () => {
  addRelease(155, { tvdb: 1550 })
  config.tmdb.apiKey = 'k'
  const fanart = { key: config.art.fanartKey, url: config.art.fanartUrl }
  Object.assign(config.art, { fanartKey: 'f', fanartUrl: `${base}/fanart` })
  try {
    route = (u, res) => {
      if (u.pathname === '/tmdb/find/1550') return json(res, { tv_results: [{ id: 55, poster_path: '/p55.jpg', backdrop_path: '/b55.jpg' }] })
      if (u.pathname === '/tmdb/tv/55/images') return json(res, { logos: [{ file_path: '/l55.png', iso_639_1: 'en' }], backdrops: [{ file_path: '/c55.jpg', iso_639_1: null, width: 1920 }] })
      if (u.pathname.startsWith('/img/')) { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(JPEG) }
      json(res, {}, 404)
    }
    const since = (n: number) => asked.slice(n).filter((a) => !a.startsWith('/img/'))
    let n = asked.length
    await getArt(155, 'poster')
    assert.deepEqual(since(n), ['/tmdb/find/1550?external_source=tvdb_id&api_key=k'], 'a poster: TMDB\'s show alone (it had one), not its images, fanart.tv or TVmaze')
    // The backdrop came with it: a banner asks nothing more.
    n = asked.length
    await getArt(155, 'banner')
    assert.deepEqual(since(n), [], 'the banner was settled by the same answer')
    // A logo: TMDB's images and fanart.tv; not TVmaze, which has none.
    n = asked.length
    await getArt(155, 'logo')
    const logoAsked = since(n)
    assert.ok(logoAsked.some((a) => a.startsWith('/tmdb/tv/55/images')) && logoAsked.some((a) => a.startsWith('/fanart/tv/1550')), logoAsked.join(' '))
    assert.ok(!asked.slice(0, n).some((a) => a.startsWith('/fanart/')), 'fanart.tv was not asked for the poster or banner')
    assert.ok(!logoAsked.some((a) => a.startsWith('/tvmaze/')), 'TVmaze is not asked for a logo')
    // The clean backdrops came with the logo's image list... but only one, so TVmaze's pictures are still to be asked.
    n = asked.length
    await getArt(155, 'clean')
    const cleanAsked = since(n)
    assert.ok(cleanAsked.some((a) => a.startsWith('/tvmaze/')), 'fewer than two clean backdrops: TVmaze is asked for more')
    const row = db.prepare('SELECT poster, banner, logos, clean, kinds FROM art_fallback WHERE series_id = 155').get() as any
    assert.match(row.poster, /p55\.jpg$/); assert.match(row.banner, /b55\.jpg$/)
    assert.match(JSON.parse(row.logos)[0], /l55\.png$/)
    assert.deepEqual(Object.keys(JSON.parse(row.kinds)).sort(), ['banner', 'clean', 'logo', 'poster'])
  } finally { config.tmdb.apiKey = ''; Object.assign(config.art, { fanartKey: fanart.key, fanartUrl: fanart.url }) }
})

test('cached artwork nothing has asked for in 60 days is removed, with its cut copies and strays (I21)', () => {
  const art = join(dir, 'art')
  const put = (hash: string, at: number) => {
    db.prepare('INSERT OR REPLACE INTO art_cache (url_hash, content_type, fetched_at, used_at) VALUES (?,?,?,?)').run(hash, 'image/jpeg', at, at)
    writeFileSync(join(art, `${hash}.jpg`), JPEG); writeFileSync(join(art, `${hash}.w342.jpg`), JPEG)
  }
  put('a'.repeat(32), now() - 61 * 86400)
  put('b'.repeat(32), now() - 5 * 86400)
  const stray = join(art, `${'c'.repeat(32)}.jpg.tmp`)
  writeFileSync(stray, 'x'); utimesSync(stray, new Date(Date.now() - 2 * 86400_000), new Date(Date.now() - 2 * 86400_000))
  pruneArtCache()
  assert.ok(!existsSync(join(art, `${'a'.repeat(32)}.jpg`)) && !existsSync(join(art, `${'a'.repeat(32)}.w342.jpg`)))
  assert.equal(db.prepare('SELECT 1 FROM art_cache WHERE url_hash = ?').get('a'.repeat(32)), undefined)
  assert.ok(existsSync(join(art, `${'b'.repeat(32)}.jpg`)), 'a picture served recently stays')
  assert.ok(!existsSync(stray), 'a stray file with no record goes once it is a day old')
})

test('a "Season 1-3" pack lists only its first season\'s files under season 1 (B102)', async () => {
  const { buildEpisodes } = await import('../src/episodes.ts')
  const id = 160, t = 16000
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, episode, label, is_pack, resolution, codec, seeders, size, time, info_hash, fetched_at)
    VALUES (?,?,?,?,1,NULL,'Season 1',1,'1080p','H.264',9,1000,?,?,?)`).run(t, id, 'Pack Show', 'Pack Show - Season 1-3', now(), 'f'.repeat(40), now())
  db.prepare('INSERT OR REPLACE INTO series_sync VALUES (?,?)').run(id, now())
  db.prepare(`INSERT OR REPLACE INTO series_net (series_id, fetched_at, lang, season_counts, ver) VALUES (?,?,?,?,?)`).run(id, now(), 'en', '{"1":2}', seasons.NET_VER)
  const files = ['Pack.Show.S01E01.mkv', 'Pack.Show.S01E02.mkv', 'Pack.Show.S02E01.mkv', 'Pack.Show.S03E01.mkv']
  files.forEach((f, i) => {
    const m = /S(\d+)E(\d+)/.exec(f)!
    db.prepare('INSERT INTO pack_files (torrent_id, idx, path, size, season, episode, episode_end) VALUES (?,?,?,?,?,?,?)').run(t, i, f, 100, +m[1], +m[2], +m[2])
  })
  db.prepare('INSERT INTO pack_listed VALUES (?,?)').run(t, now())
  seasons.catalogChanged()
  const eps = buildEpisodes(id, 1)
  assert.deepEqual(eps.map((e) => e.label), ['S01E01', 'S01E02'], 'no second and third S01E01 out of seasons 2 and 3')
})

test('episode info is read again early only for recently aired episodes still missing a picture (I23)', async () => {
  const { queueEpisodeInfo } = await import('../src/episodeinfo.ts')
  route = (_u, res) => json(res, {}, 404)
  const day = (d: number) => new Date(Date.now() - d * 86400_000).toISOString().slice(0, 10)
  const ep = db.prepare('INSERT OR REPLACE INTO episode_info (series_id, season, episode, name, overview, still, runtime, air_date) VALUES (?,1,?,?,?,?,?,?)')
  for (const id of [170, 171]) {
    listableShow(id)
    db.prepare('INSERT OR REPLACE INTO episode_info_sync VALUES (?,?)').run(id, now() - 4 * 86400)
  }
  seasons.catalogChanged()
  ep.run(170, 1, 'Old', null, null, null, day(400)) // blank for a year: it has none, and is not a reason to ask again
  ep.run(170, 2, 'Soon', null, null, null, day(-7)) // scheduled, not aired yet
  ep.run(171, 1, 'New', null, null, null, day(1)) // aired yesterday: its picture is on its way
  const before = asked.length
  await queueEpisodeInfo(170)
  assert.equal(asked.length, before, 'nothing was asked for the show with only old and future blanks')
  await queueEpisodeInfo(171)
  assert.ok(asked.length > before, 'the show with a new episode was read again')
})
