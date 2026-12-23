import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DB_PATH = ':memory:'
const { parseGroupName, isVideo } = await import('../src/btn/parse.ts')
const { seedStatus } = await import('../src/retention.ts')
const { config } = await import('../src/config.ts')
const { coverBytes } = await import('../src/ahead.ts')

test('BTN seeding requirement is fixed at 130h OR 1:1', () => {
  assert.equal(config.seed.minHours, 130)
  assert.equal(config.seed.minRatio, 1)
  assert.equal(config.seed.mode, 'any')
})

test('seedStatus: either condition is enough', () => {
  const size = 1000
  assert.equal(seedStatus({ uploaded: 0, total_size: size, seeding_time: 0 }).met, false)
  assert.equal(seedStatus({ uploaded: 999, total_size: size, seeding_time: 129 * 3600 }).met, false)
  assert.equal(seedStatus({ uploaded: 1000, total_size: size, seeding_time: 0 }).met, true) // 1:1
  assert.equal(seedStatus({ uploaded: 0, total_size: size, seeding_time: 130 * 3600 }).met, true) // 130h
})

test('ratio is measured against full torrent size', () => {
  assert.equal(seedStatus({ uploaded: 500, total_size: 1000, seeding_time: 0 }).ratio, 0.5)
})

test('parseGroupName', () => {
  assert.deepEqual(parseGroupName('Some Show - S02E05'), { season: 2, episode: 5, episodeEnd: 5, label: 'S02E05', isPack: false })
  assert.deepEqual(parseGroupName('Some Show - Season 3', 'Season'), { season: 3, episode: null, episodeEnd: null, label: 'Season 3', isPack: true })
  const d = parseGroupName('Late Show - 2024.03.01')
  assert.equal(d.label, '2024-03-01'); assert.equal(d.season, 2024)
})

test('isVideo ignores samples and non-video', () => {
  assert.equal(isVideo('a/b.mkv'), true)
  assert.equal(isVideo('a/Sample.mkv'), false)
  assert.equal(isVideo('a/b.nfo'), false)
})

const { pickRelease, qualityLabel, saysEnglish } = await import('../src/pick.ts')
const { youtubeUrl } = await import('../src/catalog.ts')
const c = (id: number, resolution: string, o: any = {}) => ({ torrent_id: id, resolution, codec: 'H.264', seeders: 10, size: 1, on_server: false, ...o })

test('source pick: a name that says English sound wins a tie, and never costs a sharper or a living copy', async () => {
  const { config } = await import('../src/config.ts')
  const was = config.transcode.mode
  config.transcode.mode = 'auto'
  try {
    const plain = c(1, '1080p', { release_name: 'Some.Show.S01E01.1080p.WEB-DL.x264-GRP' })
    const dub = c(2, '1080p', { release_name: 'Some.Show.S01E01.1080p.WEB-DL.Dual.Audio.x264-GRP' })
    assert.equal(pickRelease([plain, dub])!.torrent_id, 2) // same everything else: the dub is taken
    assert.equal(pickRelease([dub, plain])!.torrent_id, 2) // and the order the rows came back in does not matter
    assert.equal(pickRelease([dub, c(3, '720p', { release_name: 'Some.Show.S01E01.720p.Dual.Audio.x264-GRP' })])!.torrent_id, 2) // a sharper picture still wins
    assert.equal(pickRelease([dub, c(4, '1080p', { release_name: 'Some.Show.S01E01.1080p.Eng.Dub.x264-GRP', seeders: 3 })])!.torrent_id, 2) // both say English: the better seeded one wins
    assert.equal(pickRelease([c(5, '1080p', { seeders: 0, release_name: 'X.1080p.Dual.Audio' }), plain])!.torrent_id, 1) // a dead dub is still dead
    // Subtitles are not sound: an anime release saying only "Eng Subs" is not a dub, and must not beat a real one.
    assert.equal(pickRelease([c(6, '1080p', { release_name: 'Anime.S01E01.1080p.JPN.Eng.Subs.x264' }), c(7, '1080p', { release_name: 'Anime.S01E01.1080p.Eng.Dub.x264' })])!.torrent_id, 7)
  } finally { config.transcode.mode = was }
})

test('saysEnglish reads the release name, and is not fooled by subtitles', () => {
  assert.equal(saysEnglish('Show.S01.1080p.Dual.Audio.x264'), true)
  assert.equal(saysEnglish('Show.S01.1080p.ENG.DUB.x264'), true)
  assert.equal(saysEnglish('Show.S01.1080p.English.x264'), true)
  assert.equal(saysEnglish('Show.S01.1080p.MULTi.x264'), true)
  assert.equal(saysEnglish('Show.S01.1080p.JPN.Eng.Subs.x264'), false)
  assert.equal(saysEnglish('Show.S01.1080p.English.Subtitles.x264'), false)
  assert.equal(saysEnglish('Show.S01.1080p.x264-GRP'), false)
  assert.equal(saysEnglish(null), false)
  assert.equal(saysEnglish(''), false)
})

test('source pick: 1080p first, then 720p, then the rest; 4K only as a last resort', async () => {
  const { config } = await import('../src/config.ts')
  const was = config.transcode.mode
  config.transcode.mode = 'auto' // 4K is only ever a fallback when conversions are allowed at all
  try {
    assert.equal(pickRelease([c(1, '2160p'), c(2, '1080p'), c(3, '720p')])!.torrent_id, 2)
    assert.equal(pickRelease([c(1, '2160p'), c(3, '720p')])!.torrent_id, 3) // no 1080p -> 720p, not 4K
    assert.equal(pickRelease([c(1, '2160p'), c(4, 'SD')])!.torrent_id, 4) // even SD beats 4K
    assert.equal(pickRelease([c(1, '2160p'), c(3, '720p', { seeders: 0 })])!.torrent_id, 1) // nothing else alive -> 4K
    assert.equal(pickRelease([c(1, '2160p'), c(2, '1080p', { seeders: 0 })])!.torrent_id, 1) // dead 1080p is not "found"
    assert.equal(pickRelease([c(2, '1080p', { seeders: 0, on_server: true }), c(1, '2160p')])!.torrent_id, 2) // already on disk counts as alive
    assert.equal(pickRelease([c(3, '720p'), c(4, 'SD')])!.torrent_id, 3) // last resort
    assert.equal(pickRelease([]), undefined)
  } finally { config.transcode.mode = was }
  // Copy-only (the default) never takes 4K, not even when it is the only living release: that download is a
  // picture the box caps at 1080p anyway, and downloading it is exactly what this mode exists to prevent.
  assert.equal(pickRelease([c(1, '2160p'), c(3, '720p', { seeders: 0 })])!.torrent_id, 3)
  assert.equal(pickRelease([c(1, '2160p')]), undefined)
})

test('source pick tie-breaks: on-server, then H.264, then the fastest download', () => {
  assert.equal(pickRelease([c(1, '1080p', { seeders: 50 }), c(2, '1080p', { on_server: true, seeders: 1 })])!.torrent_id, 2)
  assert.equal(pickRelease([c(1, '1080p', { codec: 'H.265', seeders: 99 }), c(2, '1080p', { seeders: 5 })])!.torrent_id, 2)
  // Always the sharpest release, but of two 1080p copies a thin swarm loses even when its file is smaller: 2 seeders
  // crawl, where 99 fill the box's line.
  assert.equal(pickRelease([c(1, '1080p', { size: 8e9, seeders: 99 }), c(2, '1080p', { size: 3e9, seeders: 2 })])!.torrent_id, 1)
  // Both swarms healthy: the line is the limit, so the smaller file is the faster one, even with fewer seeders.
  assert.equal(pickRelease([c(1, '1080p', { size: 8e9, seeders: 99 }), c(2, '1080p', { size: 3e9, seeders: 12 })])!.torrent_id, 2)
  // Size and seeders weighed together: 4 GB from 4 seeders (10 GB at full speed) beats 3 GB from 1 (30 GB)...
  // ...but 2 GB from 5 seeders (4 GB) beats 5 GB from 50 (5 GB), where a fixed "healthy swarm first" rule would not.
  assert.equal(pickRelease([c(1, '1080p', { size: 5e9, seeders: 50 }), c(2, '1080p', { size: 2e9, seeders: 5 })])!.torrent_id, 2)
  // The order the rows come in never changes the answer.
  const three = [c(1, '1080p', { size: 8e9, seeders: 99 }), c(2, '1080p', { size: 3e9, seeders: 2 }), c(3, '1080p', { size: 5e9, seeders: 7 })]
  for (const rows of [three, [...three].reverse(), [three[1], three[2], three[0]]]) assert.equal(pickRelease(rows)!.torrent_id, 3)
  assert.equal(pickRelease([c(1, '1080p', { size: 3e9, seeders: 1 }), c(2, '1080p', { size: 4e9, seeders: 4 })])!.torrent_id, 2)
  // 1080p against 720p: sharpness and speed together. Typical sizes, 2.5 GB against 1.2 GB. 1080p leads...
  assert.equal(pickRelease([c(1, '720p', { size: 1.2e9, seeders: 500 }), c(2, '1080p', { size: 2.5e9, seeders: 6 })])!.torrent_id, 2)
  assert.equal(pickRelease([c(1, '720p', { size: 1.2e9, seeders: 500 }), c(2, '1080p', { size: 2.5e9, seeders: 40 })])!.torrent_id, 2)
  assert.equal(pickRelease([c(1, '720p', { size: 1.2e9, seeders: 3 }), c(2, '1080p', { size: 2.5e9, seeders: 2 })])!.torrent_id, 2) // both thin
  // ...but not to the exclusion of seeders: a 1080p with a seeder or two loses to a well-shared 720p.
  assert.equal(pickRelease([c(1, '720p', { size: 1.2e9, seeders: 500 }), c(2, '1080p', { size: 2.5e9, seeders: 1 })])!.torrent_id, 1)
  assert.equal(pickRelease([c(1, '720p', { size: 1.2e9, seeders: 50 }), c(2, '1080p', { size: 2.5e9, seeders: 3 })])!.torrent_id, 1)
  // SD has to be far quicker still: a healthy SD does not beat a 1080p with 3 seeders.
  assert.equal(pickRelease([c(1, 'SD', { size: 0.6e9, seeders: 500 }), c(2, '1080p', { size: 2.5e9, seeders: 3 })])!.torrent_id, 2)
  // Identical size: seeders break the tie, as before.
  assert.equal(pickRelease([c(1, '1080p', { seeders: 5 }), c(2, '1080p', { seeders: 9 })])!.torrent_id, 2)
  assert.deepEqual(['1080p', '2160p', '1080i', 'SD'].map(qualityLabel), ['1080p', '4K', '1080p', 'SD'])
})

test('source pick: a few KB of size is not a difference -- seeders and freshness decide', () => {
  // Get Jiro S01E04, from the live box: the cached 2280208 (size 970,313,565) is 16 KB smaller than 2280736
  // (970,329,631) and had been picked for it, ahead of 103 seeders against 100. The 0.002% difference is noise from
  // a listing months old; the swarm is the real signal.
  assert.equal(pickRelease([
    c(2280208, '1080p', { size: 970_313_565, seeders: 100, time: 1_700_000_000 }),
    c(2280736, '1080p', { size: 970_329_631, seeders: 103, time: 1_750_000_000 }),
  ])!.torrent_id, 2280736)
  // Same seeders: the newer release wins, because a stale listing is the one whose torrent has since been deleted.
  assert.equal(pickRelease([
    c(1, '1080p', { size: 970_313_565, seeders: 100, time: 1_700_000_000 }),
    c(2, '1080p', { size: 970_329_631, seeders: 100, time: 1_750_000_000 }),
  ])!.torrent_id, 2)
  // A released marked dead is never picked again, whatever seeders its cached row still claims.
  assert.equal(pickRelease([c(1, '1080p', { seeders: 100, dead: 1 }), c(2, '1080p', { seeders: 1 })])!.torrent_id, 2)
  assert.equal(pickRelease([c(1, '1080p', { seeders: 100, dead: 1 })])?.torrent_id, 1) // the only copy left still fills the tile: the play then reports it
  // A genuinely smaller file wins against more seeders when both swarms are healthy: 300 MB less is a shorter download.
  assert.equal(pickRelease([
    c(1, '1080p', { size: 1_800_000_000, seeders: 200 }),
    c(2, '1080p', { size: 1_500_000_000, seeders: 20 }),
  ])!.torrent_id, 2)
  // But not when its swarm is thin: 2 seeders take longer for 1.5 GB than 200 do for 1.8 GB.
  assert.equal(pickRelease([
    c(1, '1080p', { size: 1_800_000_000, seeders: 200 }),
    c(2, '1080p', { size: 1_500_000_000, seeders: 2 }),
  ])!.torrent_id, 1)
})

test('youtubeUrl only ever yields a youtube.com watch link', () => {
  assert.equal(youtubeUrl('dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  assert.equal(youtubeUrl('https://youtu.be/dQw4w9WgXcQ?t=3'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  assert.equal(youtubeUrl('javascript:alert(1)'), null)
  assert.equal(youtubeUrl(''), null)
})

const { isPrivateIp, sniffImage } = await import('../src/art.ts')
test('artwork safety: internal addresses blocked, only raster images accepted', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.9', '172.20.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])
    assert.equal(isPrivateIp(ip), true, ip)
  for (const ip of ['8.8.8.8', '172.32.0.1', '93.184.216.34', '2606:4700::1111']) assert.equal(isPrivateIp(ip), false, ip)
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')), null)
  assert.equal(sniffImage(Buffer.from('<html>not an image at all</html>')), null)
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg')
})

const { normalizeRating, cleanAllowed, canView, ratingClause, RATINGS } = await import('../src/ratings.ts')
test('ratings: normalisation maps movie-style and TV ratings onto the TV scale', () => {
  const m: Record<string, string> = { 'TV-Y': 'TV-Y', 'tv-y7': 'TV-Y7', 'TV-Y7-FV': 'TV-Y7', G: 'TV-G', 'TV-G': 'TV-G', PG: 'TV-PG', 'TV-PG': 'TV-PG', 'PG-13': 'TV-14', 'TV-14': 'TV-14', R: 'TV-MA', 'NC-17': 'TV-MA', 'TV-MA': 'TV-MA', '': 'Unrated', nonsense: 'Unrated' }
  for (const [raw, want] of Object.entries(m)) assert.equal(normalizeRating(raw), want, raw)
  assert.equal(normalizeRating(null), 'Unrated')
})
test('ratings: allowed lists and viewing rules', () => {
  assert.equal(cleanAllowed(undefined), null)
  assert.equal(cleanAllowed([...RATINGS]), null) // everything ticked == unrestricted
  assert.deepEqual(cleanAllowed(['TV-G', 'TV-Y', 'TV-G']), ['TV-G', 'TV-Y'])
  assert.throws(() => cleanAllowed(['PG-13']))
  const kid = { is_admin: 0, allowed: ['TV-Y', 'TV-G'] as any }
  assert.equal(canView(kid, 'TV-G'), true)
  assert.equal(canView(kid, 'TV-14'), false)
  assert.equal(canView(kid, 'Unrated'), false) // unknown rating is never shown to a restricted user
  assert.equal(canView({ is_admin: 0, allowed: [] }, 'TV-Y'), false)
  assert.equal(canView({ is_admin: 1, allowed: ['TV-Y'] as any }, 'TV-MA'), true) // admins see everything
  assert.equal(canView({ is_admin: 0, allowed: null }, 'TV-MA'), true)
  assert.deepEqual(ratingClause(kid).params, ['TV-Y', 'TV-G'])
  assert.equal(ratingClause({ is_admin: 0, allowed: [] }).sql, '0')
})

const { btnKeyStatus, setBtnApiKey } = await import('../src/settings.ts')
const { btnCall, RateLimitError, IpNotAuthorizedError, clearBtnPause } = await import('../src/btn/client.ts')

test('settings: saved BTN key overrides the environment, status never exposes it, clearing reverts', () => {
  config.btn.apiKey = ''
  setBtnApiKey('abcdef123456')
  assert.equal(config.btn.apiKey, 'abcdef123456')
  const st = btnKeyStatus()
  assert.deepEqual(st, { configured: true, source: 'settings', hint: '3456' })
  assert.ok(!JSON.stringify(st).includes('abcdef'))
  setBtnApiKey('')
  assert.deepEqual(btnKeyStatus(), { configured: false, source: null, hint: null })
})

test('BTN client: no jsonrpc field, -32002 is a rate limit, -32004 is an unapproved IP', async () => {
  config.btn.apiKey = 'k'
  const realFetch = globalThis.fetch
  let sent: any
  let reply: any = { result: { ok: 1 } }
  globalThis.fetch = (async (_u: any, init: any) => { sent = JSON.parse(init.body); return new Response(JSON.stringify(reply)) }) as any
  try {
    assert.deepEqual(await btnCall('userInfo'), { ok: 1 })
    assert.ok(!('jsonrpc' in sent) && sent.id && sent.params.key === 'k')
    reply = { result: null, error: { code: -32002, message: 'Call limit exceeded' } }
    await assert.rejects(btnCall('userInfo'), RateLimitError)
    clearBtnPause() // BTN's limit reply pauses every call (see btn.test.ts); this test goes on to other replies
    reply = { result: null, error: { code: -32004, message: 'IP not authorised' } }
    await assert.rejects(btnCall('userInfo'), IpNotAuthorizedError)
    reply = { result: null, error: { code: 0, message: 'boom' } }
    await assert.rejects(btnCall('userInfo'), /boom/)
  } finally { globalThis.fetch = realFetch; config.btn.apiKey = '' }
})

const { setQb, clearQb, qbStatus } = await import('../src/settings.ts')

test('settings: qBittorrent override keeps the old password when left blank, never reports it, and can revert', () => {
  const env = { ...config.qb }
  config.qb.pass = 'envpass'
  setQb({ url: 'http://qb.local:9090/', user: 'me', password: '' })
  assert.equal(config.qb.url, 'http://qb.local:9090')
  assert.equal(config.qb.user, 'me')
  assert.equal(config.qb.pass, 'envpass') // blank = keep
  setQb({ url: 'http://qb.local:9090', user: 'me', password: 'newpass' })
  assert.equal(config.qb.pass, 'newpass')
  const st = qbStatus()
  assert.deepEqual(st, { url: 'http://qb.local:9090', user: 'me', passwordSet: true, source: 'settings' })
  assert.ok(!JSON.stringify(st).includes('newpass'))
  clearQb()
  assert.equal(config.qb.url, env.url)
  assert.equal(qbStatus().source, 'environment')
})

const { setTmdbApiKey, tmdbKeyStatus } = await import('../src/settings.ts')

test('settings: TMDB key overrides the environment, status hides it, clearing reverts', () => {
  const env = config.tmdb.apiKey
  setTmdbApiKey('tmdbsecret7788')
  assert.equal(config.tmdb.apiKey, 'tmdbsecret7788')
  const st = tmdbKeyStatus()
  assert.deepEqual(st, { configured: true, source: 'settings', hint: '7788' })
  assert.ok(!JSON.stringify(st).includes('tmdbsecret'))
  setTmdbApiKey('')
  assert.equal(config.tmdb.apiKey, env)
})

const { parseEpisodeTag } = await import('../src/btn/parse.ts')
const { visibleSeasons } = await import('../src/seasons.ts')
const { torrentFiles } = await import('../src/btn/torrentfile.ts')

test('episode tags: normal, double episodes, 1x02, and no false hits on resolutions', () => {
  assert.deepEqual(parseEpisodeTag('Show.S01E02.1080p.WEB'), { season: 1, episode: 2, episodeEnd: 2 })
  assert.deepEqual(parseEpisodeTag('Show.S01E02E03.720p'), { season: 1, episode: 2, episodeEnd: 3 })
  assert.deepEqual(parseEpisodeTag('Show - S01E05-E06'), { season: 1, episode: 5, episodeEnd: 6 })
  assert.deepEqual(parseEpisodeTag('Show - S01E05-1080p'), { season: 1, episode: 5, episodeEnd: 5 })
  assert.deepEqual(parseEpisodeTag('Show 2x07 HDTV'), { season: 2, episode: 7, episodeEnd: 7 })
  assert.equal(parseEpisodeTag('Show.1920x1080.mkv'), null)
  assert.equal(parseEpisodeTag('Season 3'), null)
})

const ep = (season: number, episode: number, end?: number) => ({ season, episode, episode_end: end ?? episode, is_pack: 0 })
const pack = (season: number) => ({ season, episode: null, episode_end: null, is_pack: 1 })
const seasons = (rows: any[]) => [...visibleSeasons(rows)]

test('seasons: a show needs a complete season 1, or it is not listed', () => {
  assert.deepEqual(seasons([]), [])
  assert.deepEqual(seasons([ep(2, 1), ep(2, 2)]), []) // no season 1
  assert.deepEqual(seasons([ep(1, 2), ep(1, 3)]), []) // season 1 starts at E02
  assert.deepEqual(seasons([ep(1, 1), ep(1, 2), ep(1, 4)]), []) // E03 missing
  assert.deepEqual(seasons([ep(1, 1), ep(1, 2), ep(1, 3)]), [[1, 'episodes']])
})

test('seasons: only the next sequential season may follow, and only when whole', () => {
  const s1 = [ep(1, 1), ep(1, 2)]
  assert.deepEqual(seasons([...s1, ep(3, 1), ep(3, 2)]), [[1, 'episodes']]) // 1 and 3 but no 2: only 1
  assert.deepEqual(seasons([...s1, ep(2, 1), ep(2, 3)]), [[1, 'episodes']]) // season 2 has a hole
  assert.deepEqual(seasons([...s1, ep(2, 1), ep(2, 2), ep(3, 2)]), [[1, 'episodes'], [2, 'episodes']])
  assert.deepEqual(seasons([...s1, ep(2, 1), ep(2, 2), ep(4, 1)]).map(([n]) => n), [1, 2]) // 3 missing hides 4
})

test('seasons: packs fill seasons with no complete set of single episodes', () => {
  assert.deepEqual(seasons([pack(1)]), [[1, 'pack']])
  assert.deepEqual(seasons([pack(1), ep(1, 1), ep(1, 3)]), [[1, 'pack']]) // singles have a hole, the pack is whole
  assert.deepEqual(seasons([pack(1), ep(1, 1), ep(1, 2), ep(1, 3)]), [[1, 'episodes']]) // complete singles win over a living pack: one episode at a time
  assert.deepEqual(seasons([ep(1, 1), ep(1, 2), pack(2)]), [[1, 'episodes'], [2, 'pack']]) // no pack for season 1: unbroken singles count
})

test('seasons: with the real season length known, one episode is not a season, and whole singles win over a pack', () => {
  const sizes = (o: Record<number, number>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]))
  const withLen = (rows: any[], o: Record<number, number>) => [...visibleSeasons(rows, sizes(o))]
  assert.deepEqual(withLen([ep(1, 1)], { 1: 10 }), []) // only E01 of ten: not listed
  assert.deepEqual(withLen([pack(1), ep(1, 1)], { 1: 10 }), [[1, 'pack']]) // the pack carries the season, not the lone E01
  assert.deepEqual(withLen([pack(1), ep(1, 1), ep(1, 2)], { 1: 2 }), [[1, 'episodes']]) // singles reach the length: they are fetched, not the pack
  assert.deepEqual(withLen([ep(1, 1), ep(1, 2), ep(2, 1)], { 1: 2, 2: 8 }), [[1, 'episodes'], [2, 'episodes']]) // season 2 is short: listed as far as it goes
  assert.deepEqual(withLen([ep(1, 1, 2)], { 1: 2 }), [[1, 'episodes']]) // a double episode covers both
})

test('seasons: dead shows are not listed: a dead pack carries nothing, and a season needs something alive', () => {
  const dead = { ...pack(1), alive: false }
  assert.deepEqual(seasons([dead, ep(1, 1), ep(1, 2)]), [[1, 'episodes']])
  assert.deepEqual(seasons([dead, ep(1, 1), ep(1, 3)]), []) // singles have a hole, and nothing living fills it
  assert.deepEqual(seasons([dead]), []) // nothing to fetch: the show is not offered
  assert.deepEqual(seasons([{ ...ep(1, 1), alive: false }, { ...ep(1, 2), alive: false }]), []) // every single dead too
  assert.deepEqual(seasons([ep(1, 1), ep(1, 2), { ...pack(2), alive: false }]), [[1, 'episodes']]) // a dead season 2 ends the list
  assert.deepEqual(seasons([{ ...pack(1), alive: false, held: true }]), [[1, 'pack']]) // on the box: it plays, whoever seeds it
  assert.deepEqual(seasons([dead, { ...pack(1), alive: true }, ep(1, 1), ep(1, 3)]), [[1, 'pack']]) // one live pack is enough when singles have a hole
})

test('seasons: a release that could never be chosen (a conversion in copy-only mode) carries no season', () => {
  const never = { usable: false, playable: false }
  // Mostly anime: every copy H.265 or 10-bit. Listed, the season opened on nothing at all.
  assert.deepEqual(seasons([{ ...pack(1), ...never }]), [])
  assert.deepEqual(seasons([{ ...ep(1, 1), ...never }, { ...ep(1, 2), ...never }]), [])
  // A season 2 like that ends the list after season 1.
  assert.deepEqual(seasons([ep(1, 1), ep(1, 2), { ...pack(2), ...never }]), [[1, 'episodes']])
  // One such episode leaves a hole the others cannot fill...
  assert.deepEqual(seasons([ep(1, 1), { ...ep(1, 2), ...never }]), [])
  // ...unless a copy that can play covers it, or a pack that can.
  assert.deepEqual(seasons([ep(1, 1), { ...ep(1, 2), ...never }, ep(1, 2)]), [[1, 'episodes']])
  assert.deepEqual(seasons([ep(1, 1), { ...ep(1, 2), ...never }, pack(1)]), [[1, 'pack']])
  // A 4K-only season outside copy-only mode still lists: 4K is the fallback when nothing else is there.
  assert.deepEqual(seasons([{ ...ep(1, 1), playable: false }, { ...ep(1, 2), playable: false }]), [[1, 'episodes']])
})

test('seasons: single episodes are preferred over a pack, unless the singles cannot carry the season or the pack is already here', () => {
  const sizes = (o: Record<number, number>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]))
  const withLen = (rows: any[], o: Record<number, number>) => [...visibleSeasons(rows, sizes(o))]
  const s1 = [ep(1, 1), ep(1, 2)]
  // A whole season as singles, with a living pack beside it: the singles.
  assert.deepEqual(withLen([pack(1), ...s1, pack(2), ep(2, 1), ep(2, 2), ep(2, 3)], { 1: 2, 2: 3 }), [[1, 'episodes'], [2, 'episodes']])
  // A pack already on disk keeps its season: nothing is downloaded twice.
  assert.deepEqual(seasons([{ ...pack(1), held: true }, ...s1]), [[1, 'pack']])
  // A single nobody seeds cannot carry the season against a living pack...
  assert.deepEqual(seasons([pack(1), ep(1, 1), { ...ep(1, 2), alive: false }]), [[1, 'pack']])
  // ...nor one that could not be played as the source (4K, or a conversion in copy-only mode).
  assert.deepEqual(seasons([pack(1), ep(1, 1), { ...ep(1, 2), playable: false }]), [[1, 'pack']])
  // With no pack to fall back on, a dead single still fills its hole beside living ones (it shows as locked).
  assert.deepEqual(seasons([ep(1, 1), { ...ep(1, 2), alive: false }]), [[1, 'episodes']])
})

test('seasons: the newest season, still arriving as single episodes, is listed with what there is', () => {
  const sizes = (o: Record<number, number>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]))
  const withLen = (rows: any[], o: Record<number, number>) => [...visibleSeasons(rows, sizes(o))]
  const s1 = [ep(1, 1), ep(1, 2)]
  assert.deepEqual(withLen([...s1, ep(2, 1), ep(2, 2), ep(2, 3)], { 1: 2, 2: 10 }), [[1, 'episodes'], [2, 'episodes']]) // 3 of 10 so far
  assert.deepEqual(withLen([...s1, pack(2), ep(2, 1), ep(2, 2), ep(2, 3)], { 1: 2, 2: 10 }), [[1, 'episodes'], [2, 'pack']]) // a pack holds more than the singles so far
  assert.deepEqual(withLen([...s1, ep(2, 1), ep(3, 1)], { 1: 2, 2: 10, 3: 10 }), [[1, 'episodes'], [2, 'episodes']]) // a partial season ends the list
  assert.deepEqual(withLen([...s1, ep(2, 1), ep(2, 3)], { 1: 2, 2: 10 }), [[1, 'episodes']]) // a hole is not "still arriving"
  assert.deepEqual(withLen([ep(1, 1), ep(1, 2)], { 1: 10 }), []) // season 1 is never listed partial
})

test('seasons: double episodes cover both numbers; specials and date shows never count', () => {
  assert.deepEqual(seasons([ep(1, 1, 2), ep(1, 3)]), [[1, 'episodes']])
  assert.deepEqual(seasons([ep(0, 1), ep(1, 1)]), [[1, 'episodes']])
  assert.deepEqual(seasons([{ season: 2024, episode: null, episode_end: null, is_pack: 0 }]), [])
})

test('torrentFiles reads single- and multi-file torrents', () => {
  const ben = (v: any): string => typeof v === 'number' ? `i${v}e` : typeof v === 'string' ? `${Buffer.byteLength(v)}:${v}` : Array.isArray(v) ? `l${v.map(ben).join('')}e`
    : `d${Object.keys(v).sort().map((k) => ben(k) + ben(v[k])).join('')}e`
  const multi = Buffer.from(ben({ info: { name: 'Show.S01', files: [{ length: 100, path: ['S01E01.mkv'] }, { length: 200, path: ['sub', 'S01E02.mkv'] }] } }))
  assert.deepEqual(torrentFiles(multi), [{ path: 'Show.S01/S01E01.mkv', size: 100 }, { path: 'Show.S01/sub/S01E02.mkv', size: 200 }])
  assert.deepEqual(torrentFiles(Buffer.from(ben({ info: { name: 'a.mkv', length: 5 } }))), [{ path: 'a.mkv', size: 5 }])
  assert.throws(() => torrentFiles(Buffer.from('d4:spam')))
})

const { createUser, createInvite, redeemInvite, newSession, sessionUser, tvToken, userForTvToken, login, hasPassword, setOwnPassword } = await import('../src/auth.ts')

test('a child account (not admin, no TV-MA) signs in by name alone; everyone else needs a password', async () => {
  assert.throws(() => createUser('pwless', '', false), /8 characters/)
  assert.throws(() => createUser('pwless', '', false, ['TV-14', 'TV-MA']), /8 characters/)
  assert.throws(() => createUser('pwless', '', true, ['TV-Y']), /8 characters/)
  const kid = createUser('pwless', '', false, ['TV-Y', 'Unrated'])
  assert.equal(hasPassword(kid.id), false)
  assert.ok('token' in await login('pwless', ''))
  assert.ok('token' in await login('pwless', 'anything'), 'a child is never asked for one')
  await setOwnPassword(kid.id, '', 'kidpassword1') // no current password to prove
  assert.equal(hasPassword(kid.id), true)
  const teen = createUser('teenpw', 'password123', false, ['TV-14'])
  assert.ok('token' in await login('teenpw', ''), 'a child with a password still signs in without it')
  assert.ok('refused' in await login('nobody-here', ''))
  createUser('grownpw', 'password123', false, ['TV-MA'])
  assert.ok('refused' in await login('grownpw', ''))
  assert.ok('token' in await login('grownpw', 'password123'))
  assert.ok(teen)
})

test('sign-in links work once; sessions and TV links are checked', () => {
  const u = createUser('ann', 'password123', false)
  const inv = createInvite(u.id)
  const r = redeemInvite(inv)
  assert.equal(r?.userId, u.id)
  assert.equal(redeemInvite(inv), null, 'second use is refused')
  assert.equal(redeemInvite('0'.repeat(48)), null)
  assert.equal(sessionUser(r!.session), u.id)
  assert.equal(sessionUser('f'.repeat(64)), null)
  assert.notEqual(newSession(u.id), newSession(u.id))
  const tok = tvToken(u.id)
  assert.equal(userForTvToken(tok)?.id, u.id)
  assert.equal(userForTvToken(tok.slice(0, -1) + (tok.endsWith('0') ? '1' : '0')), null, 'a tampered token is refused')
  assert.equal(userForTvToken(`${u.id}.1.${'0'.repeat(32)}`), null)
})

test('assertSpace refuses when the disk would fill up', async () => {
  const { assertSpace } = await import('../src/health.ts')
  assert.doesNotThrow(() => assertSpace(0))
  config.minFreeGb = 1e9 // more than any disk
  assert.throws(() => assertSpace(1), /out of storage/)
  config.minFreeGb = 10
})

const { normalizeStreamer, primaryGenre, isHiddenService, STREAMERS } = await import('../src/networks.ts')
const { curateHome, ROW_SIZE } = await import('../src/home.ts')

test('streaming services are recognised however a source spells them', () => {
  assert.equal(normalizeStreamer('Netflix'), 'Netflix')
  assert.equal(normalizeStreamer('Disney+'), 'Disney+')
  assert.equal(normalizeStreamer('Disney Plus'), 'Disney+')
  assert.equal(normalizeStreamer('Apple TV+'), 'Apple TV+')
  assert.equal(normalizeStreamer('Apple TV'), 'Apple TV+')
  assert.equal(normalizeStreamer('HBO'), 'HBO')
  assert.equal(normalizeStreamer('HBO Max'), 'HBO')
  assert.equal(normalizeStreamer('Max'), 'HBO')
  assert.equal(normalizeStreamer('Cinemax'), null)
  assert.equal(normalizeStreamer('Crave'), 'Crave')
  assert.equal(normalizeStreamer('Showcase'), 'Showcase')
  assert.equal(normalizeStreamer('AMC'), null)
  assert.equal(normalizeStreamer('Paramount+'), 'Paramount+')
  assert.equal(normalizeStreamer('Paramount Plus'), 'Paramount+')
  assert.equal(normalizeStreamer('Paramount Network'), null)
  // Disney brands its shows across several channels, and Disney+ carries Hulu and National Geographic: all of these belong
  // to the Disney+ row. Most Disney+ series are filed under "Disney Channel" by the metadata, not under "Disney+".
  assert.equal(normalizeStreamer('Disney Channel'), 'Disney+')
  assert.equal(normalizeStreamer('Disney Junior'), 'Disney+')
  assert.equal(normalizeStreamer('National Geographic'), 'Disney+')
  assert.equal(normalizeStreamer('Hulu'), 'Disney+')
  assert.equal(normalizeStreamer(null), null)
})

test('Netflix is recognised but is never put on the home screen', () => {
  assert.equal(normalizeStreamer('Netflix'), 'Netflix')
  assert.ok(isHiddenService('Netflix'))
  for (const s of STREAMERS) assert.ok(!isHiddenService(s), `${s} is on the home screen`)
  assert.ok(!isHiddenService(null) && !isHiddenService('HBO'))
})

test('a show has one primary genre: the most specific it has', () => {
  assert.equal(primaryGenre(['Drama', 'Documentary']), 'Documentary')
  assert.equal(primaryGenre(['Comedy', 'Animation', 'Family']), 'Animation')
  assert.equal(primaryGenre(['Drama', 'Crime']), 'Crime')
  assert.equal(primaryGenre(['Drama']), 'Drama')
  assert.equal(primaryGenre(['Zzz']), 'Zzz')
  assert.equal(primaryGenre([]), null)
})

const row = (id: number, genres: string[], latest = id) => ({ id, name: `S${id}`, poster: `/p${id}`, banner: null, genres, latest })
const info = (streamer: string | null, first_air: string, trending: number | null = null, popularity = 10) => ({ streamer, first_air, notable: true, popularity, trending })

test('home: the services, ten to a full row, a short row for a thin service, and Netflix and Disney+ nowhere', () => {
  const rows: any[] = [], net = new Map<number, any>()
  let id = 1
  const add = (n: number, streamer: string | null, genre: string, trending = false) => {
    for (let i = 0; i < n; i++, id++) { rows.push(row(id, [genre])); net.set(id, info(streamer, `20${String(10 + (id % 14))}-01-01`, trending ? id : null, id)) }
  }
  add(12, 'HBO', 'Crime', true)       // trending, on HBO
  add(10, 'Disney+', 'Animation')      // kept in the library (searches, lists, plays) but not on the home screen
  add(4, 'Crave', 'Comedy')            // too few for a row of ten: it gets a short row of its own instead
  add(22, 'Netflix', 'Drama')          // where they watch anyway: never on the home screen
  add(15, null, 'Drama')               // on none of the services: never on the home screen
  const { hero, sections } = curateHome(rows, net)
  assert.ok(hero && net.get(hero.id)!.trending != null, 'the billboard is a trending show')
  for (const s of sections.filter((x) => x.title !== 'New on Crave')) assert.equal(s.series.length, ROW_SIZE, `${s.title} has ${s.series.length}`)
  const titles = sections.map((s) => s.title)
  assert.equal(titles[0], 'Trending shows')
  assert.ok(titles.indexOf('New on HBO') < titles.indexOf('New on Crave'), 'rows follow the services\' order')
  assert.ok(!titles.includes('New on Netflix'), 'Netflix is not on the home screen')
  assert.ok(!titles.includes('New on Disney+'), 'Disney+ is not on the home screen either')
  assert.ok(!titles.includes('New on Showcase') && !titles.includes('New on Apple TV+'), 'a service with no shows has no row')
  const crave = sections.find((s) => s.title === 'New on Crave')
  assert.equal(crave?.series.length, 4, 'four Crave shows make a short row, not no row at all')
  assert.ok(!sections.some((s) => s.title === 'Comedy'), 'four shows cannot make a genre row')
  // A hidden service is off every row, the billboard included, but the rest of the library still fills the genre rows.
  const onHome = [hero!.id, ...sections.flatMap((s) => s.series.map((r) => r.id))]
  assert.ok(onHome.every((i) => net.get(i)!.streamer !== 'Netflix'), 'no Netflix show on any row')
  assert.ok(!sections.some((s) => s.title.startsWith('New on Disney+')), 'no Disney+ row')
  assert.ok(onHome.every((i) => net.get(i)!.streamer !== 'Disney+'), 'no Disney+ show on a service row or the billboard')
  const onService = [hero!.id, ...sections.filter((s) => s.title === 'Trending shows' || s.title.startsWith('New on ')).flatMap((s) => s.series.map((r) => r.id))]
  assert.ok(onService.every((i) => net.get(i)!.streamer), 'the billboard, trending and service rows are only shows on a service')
})

test('home: a library of nothing but Netflix leaves the home screen with no discovery rows', () => {
  const rows: any[] = [], net = new Map<number, any>()
  for (let i = 1; i <= 20; i++) { rows.push(row(i, [i % 2 ? 'Drama' : 'Comedy'])); net.set(i, info('Netflix', `2021-01-${String(i).padStart(2, '0')}`, i)) }
  const { hero, sections } = curateHome(rows, net)
  assert.equal(hero, null)
  assert.deepEqual(sections, [])
})

test('home: curateHome returns its rows, not undefined (the home page draws nothing without them)', () => {
  const rows: any[] = [], net = new Map<number, any>()
  for (let i = 1; i <= 12; i++) { rows.push(row(i, ['Drama'])); net.set(i, info('HBO', `2020-01-${String(i).padStart(2, '0')}`, i)) }
  // The declared return type is not checked against a function that never returns, so only the shape caught this.
  const out: any = curateHome(rows, net)
  assert.equal(typeof out, 'object', 'curateHome must return an object')
  assert.ok(Array.isArray(out.sections), 'sections must be an array: the page calls home.sections.entries()')
  assert.ok('hero' in out, 'hero is always a key, null or not')
  assert.ok(out.sections.length > 0)
  assert.deepEqual(Object.keys(curateHome([], new Map())).sort(), ['hero', 'sections'], 'an empty library still answers with the shape')
})

test('home: a service with a few shows is topped up from shows already shown rather than left short', () => {
  const rows: any[] = [], net = new Map<number, any>()
  for (let i = 1; i <= 14; i++) { rows.push(row(i, ['Drama'])); net.set(i, info('HBO', `2020-01-${String(i).padStart(2, '0')}`, i <= 12 ? i : null)) }
  const { sections } = curateHome(rows, net)
  // Two rows is under the four a page needs, so a "Newest additions" row (which may repeat shows) makes up the numbers.
  assert.deepEqual(sections.map((s) => s.title), ['Trending shows', 'New on HBO', 'Newest additions'])
  for (const s of sections) assert.equal(s.series.length, ROW_SIZE)
  const mine = new Set([1, 2, 3, 4, 5])
  const above = curateHome(rows, net, mine).sections[0].series
  assert.equal(above.length, ROW_SIZE)
  assert.ok(above.slice(0, 5).every((r) => !mine.has(r.id)), 'shows already above (My List) only come back last, to fill the row')
})

test('home: genre rows only appear with ten shows not yet shown, and no rows when too little is known', () => {
  const rows: any[] = [], net = new Map<number, any>()
  for (let i = 1; i <= 90; i++) { rows.push(row(i, [i % 2 ? 'Drama' : 'Comedy'])); net.set(i, info(['HBO', 'Showcase', 'Apple TV+'][i % 3], `2021-01-${String((i % 28) + 1).padStart(2, '0')}`)) }
  const { hero, sections } = curateHome(rows, net)
  for (const s of sections) assert.equal(s.series.length, ROW_SIZE, s.title)
  assert.ok(sections.some((s) => s.title === 'Drama' || s.title === 'Comedy'), 'genre rows follow the service rows')
  const ids = [hero!.id, ...sections.flatMap((s) => s.series.map((r) => r.id))]
  const dupes = ids.length - new Set(ids).size
  assert.ok(dupes <= 4, `repeats only come from topping up a thin row (${dupes})`)
  const none = curateHome([row(1, ['Drama']), row(2, ['Drama'])], new Map())
  assert.deepEqual(none.sections, []) // too little to make any row
  assert.ok(none.hero, 'but the billboard still shows the newest show, rather than an empty page')
})

test('library: only English-language shows, and a season is judged against its real length', async () => {
  const { db } = await import('../src/db.ts')
  const { listable, catalogChanged, isEnglish } = await import('../src/seasons.ts')
  assert.ok(isEnglish('en') && isEnglish('English') && isEnglish(null) && !isEnglish('ko') && !isEnglish('Korean'))
  const rel = db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, episode, episode_end, is_pack, info_hash, fetched_at, seeders, codec) VALUES (?,?,?,?,?,?,?,?,?,0,5,'H.264')`)
  let t = 1
  const show = (id: number, eps: number[], opts: { pack?: boolean; lang?: string | null; counts?: Record<number, number>; read?: boolean } = {}) => {
    for (const e of eps) rel.run(t++, id, `S${id}`, `S${id} - S01E${e}`, 1, e, e, 0, `h${t}`)
    if (opts.pack) rel.run(t++, id, `S${id}`, `S${id} - Season 1`, 1, null, null, 1, `h${t}`)
    db.prepare('INSERT INTO series_sync VALUES (?,0)').run(id)
    if (opts.read !== false) db.prepare(`INSERT INTO series_net (series_id, fetched_at, lang, season_counts, ver) VALUES (?,0,?,?,3)`).run(id, opts.lang === undefined ? 'en' : opts.lang, JSON.stringify(opts.counts ?? {}))
  }
  show(1, [1], { counts: { 1: 10 } })                       // only E01 of ten, no pack: not a season 1
  show(2, [1], { counts: { 1: 10 }, pack: true })           // E01 plus the pack: the pack carries it
  show(3, [1, 2, 3], { counts: { 1: 3 } })                  // all three: fine
  show(4, [1, 2, 3], { counts: { 1: 3 }, lang: 'ko' })      // not English
  show(5, [1, 2, 3], { counts: { 1: 3 }, lang: 'English' })
  show(6, [1, 2, 3], { read: false })                       // language and lengths not read yet
  show(7, [1, 2, 3], { lang: null })                        // read, but nobody knows the language or the lengths: let through
  catalogChanged()
  const l = listable()
  assert.deepEqual([...l.keys()].sort(), [2, 3, 5, 7])
  assert.equal(l.get(2)!.get(1), 'pack')
  assert.equal(l.get(3)!.get(1), 'episodes')
})

test('ratings: IMDb (through OMDb) is the source, TMDB the fallback, and an admin can no longer set one', async () => {
  const { createServer } = await import('node:http')
  const { lookupImdb } = await import('../src/ratings.ts')
  const asked: string[] = []
  const srv = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x'); asked.push(`${u.searchParams.get('i')}|${u.searchParams.get('apikey')}`)
    const i = u.searchParams.get('i')
    res.setHeader('content-type', 'application/json')
    if (i === 'tt1') return void res.end(JSON.stringify({ Response: 'True', Rated: 'TV-MA', imdbRating: '9.5' }))
    if (i === 'tt2') return void res.end(JSON.stringify({ Response: 'True', Rated: 'N/A', imdbRating: 'N/A' }))
    if (i === 'tt3') return void res.end(JSON.stringify({ Response: 'False', Error: 'Invalid API key!' }))
    res.end(JSON.stringify({ Response: 'False', Error: 'Incorrect IMDb ID.' }))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const old = { ...config.omdb }
  config.omdb.apiUrl = `http://127.0.0.1:${(srv.address() as any).port}`; config.omdb.apiKey = 'k&1'
  try {
    assert.deepEqual(await lookupImdb('tt1'), { rating: 'TV-MA', score: 9.5 })
    assert.deepEqual(await lookupImdb('tt2'), { rating: null, score: null }) // IMDb has no certificate for it
    assert.deepEqual(await lookupImdb('tt404'), { rating: null, score: null })
    await assert.rejects(lookupImdb('tt3'), /Invalid API key/)
    assert.equal(asked[0], 'tt1|k&1')
  } finally { Object.assign(config.omdb, old); srv.close() }
  const ratings = await import('../src/ratings.ts')
  assert.ok(!('setRating' in ratings), 'ratings are always automatic')
})

test('networks: a show\'s service, language and season lengths are read (the airing season counts what has aired)', async () => {
  const { createServer } = await import('node:http')
  const { db } = await import('../src/db.ts')
  const { ensureNet, netInfo } = await import('../src/networks.ts')
  const { NET_VER } = await import('../src/seasons.ts')
  const srv = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url!.startsWith('/find/900')) return void res.end(JSON.stringify({ tv_results: [{ id: 5 }] }))
    // ABC first aired it, Disney+ carries it in Canada (and Crave in the US, which is not where Flix is): it is Disney+'s.
    if (req.url!.startsWith('/find/901')) return void res.end(JSON.stringify({ tv_results: [{ id: 6 }] }))
    if (req.url!.startsWith('/tv/6?')) return void res.end(JSON.stringify({ original_language: 'en', networks: [{ name: 'ABC' }], seasons: [{ season_number: 1, episode_count: 8 }],
      'watch/providers': { results: { CA: { flatrate: [{ provider_name: 'Disney Plus' }], buy: [{ provider_name: 'Netflix' }] }, US: { flatrate: [{ provider_name: 'Crave' }] } } } }))
    // HBO's own, streaming in Canada on Crave and on "Netflix basic with Ads": Netflix carries it here, so it is hidden too.
    if (req.url!.startsWith('/find/902')) return void res.end(JSON.stringify({ tv_results: [{ id: 7 }] }))
    if (req.url!.startsWith('/tv/7?')) return void res.end(JSON.stringify({ original_language: 'en', networks: [{ name: 'HBO' }], seasons: [{ season_number: 1, episode_count: 8 }],
      'watch/providers': { results: { CA: { flatrate: [{ provider_name: 'Crave' }, { provider_name: 'Netflix basic with Ads' }] } } } }))
    if (req.url!.startsWith('/tv/5')) return void res.end(JSON.stringify({ original_language: 'en', networks: [{ name: 'Cinemax' }, { name: 'HBO' }], first_air_date: '2024-02-02', popularity: 80,
      'watch/providers': { results: { CA: { flatrate: [{ provider_name: 'Crave' }] }, US: { flatrate: [{ provider_name: 'Netflix' }] } } },
      seasons: [{ season_number: 0, episode_count: 3 }, { season_number: 1, episode_count: 8 }, { season_number: 2, episode_count: 10 }],
      last_episode_to_air: { season_number: 2, episode_number: 4 } }))
    res.statusCode = 404; res.end('{}')
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const old = { ...config.tmdb, tvmaze: config.art.tvmazeUrl }
  config.tmdb.apiUrl = `http://127.0.0.1:${(srv.address() as any).port}`; config.tmdb.apiKey = 'k'; config.art.tvmazeUrl = ''
  try {
    db.prepare(`INSERT INTO releases (torrent_id, series_id, series, tvdb_id, group_name, info_hash, fetched_at) VALUES (9001, 90, 'Net Show', 900, 'Net Show - S01E01', 'hh', 0)`).run()
    await ensureNet(90)
    const r = db.prepare('SELECT streamer, lang, season_counts, ver FROM series_net WHERE series_id = 90').get() as any
    assert.equal(r.streamer, 'HBO'); assert.equal(r.lang, 'en'); assert.equal(r.ver, NET_VER)
    assert.deepEqual(JSON.parse(r.season_counts), { 1: 8, 2: 4 })
    assert.equal(netInfo().get(90)!.popularity, 80)
    // Where a show streams in the watch region (Canada) decides, whoever first aired it: Netflix, Disney+ and Prime Video are hidden.
    db.prepare(`INSERT INTO releases (torrent_id, series_id, series, tvdb_id, group_name, info_hash, fetched_at) VALUES (9011, 91, 'ABC Show', 901, 'ABC Show - S01E01', 'h91', 0)`).run()
    db.prepare(`INSERT INTO releases (torrent_id, series_id, series, tvdb_id, group_name, info_hash, fetched_at) VALUES (9021, 92, 'Both Show', 902, 'Both Show - S01E01', 'h92', 0)`).run()
    await ensureNet(91); await ensureNet(92)
    const { isBrowsableService } = await import('../src/networks.ts')
    const streamer = (id: number) => (db.prepare('SELECT streamer FROM series_net WHERE series_id = ?').get(id) as any).streamer
    assert.equal(streamer(91), 'Disney+'); assert.equal(isBrowsableService(streamer(91)), false)
    assert.equal(streamer(92), 'Netflix'); assert.equal(isBrowsableService(streamer(92)), false)
  } finally { config.tmdb.apiUrl = old.apiUrl; config.tmdb.apiKey = old.apiKey; config.art.tvmazeUrl = old.tvmaze; srv.close() }
})

test('episode pictures: gaps in TMDB are patched from TVmaze, then TMDB\'s other images', async () => {
  const { createServer } = await import('node:http')
  const { db } = await import('../src/db.ts')
  const { queueEpisodeInfo, episodeInfoFor } = await import('../src/episodeinfo.ts')
  const { catalogChanged } = await import('../src/seasons.ts')
  let base = ''
  const srv = createServer((req, res) => {
    const u = req.url!
    res.setHeader('content-type', 'application/json')
    if (u.startsWith('/tmdb/find/700')) return void res.end(JSON.stringify({ tv_results: [{ id: 7 }] }))
    if (u.startsWith('/tmdb/tv/7/season/1/episode/3/images')) return void res.end(JSON.stringify({ stills: [{ file_path: '/ep3.jpg' }] }))
    if (u.startsWith('/tmdb/tv/7/season/1/episode/4/images')) return void res.end(JSON.stringify({ stills: [] }))
    if (u.startsWith('/tmdb/tv/7/season/1')) return void res.end(JSON.stringify({ episodes: [
      { episode_number: 1, name: 'One', still_path: '/one.jpg' }, { episode_number: 2, name: 'Two' }, { episode_number: 3, name: 'Three' }, { episode_number: 4, name: 'Four' }] }))
    if (u.startsWith('/tvmaze/lookup/shows')) return void res.end(JSON.stringify({ id: 70 }))
    if (u.startsWith('/tvmaze/shows/70/episodes')) return void res.end(JSON.stringify([{ season: 1, number: 2, name: 'Two!', image: { original: 'https://static.tvmaze.com/two.jpg' } }]))
    res.statusCode = 404; res.end('{}')
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(srv.address() as any).port}`
  const old = { api: config.tmdb.apiUrl, key: config.tmdb.apiKey, tv: config.art.tvmazeUrl, img: config.art.tmdbImages }
  Object.assign(config.tmdb, { apiUrl: `${base}/tmdb`, apiKey: 'k' }); config.art.tvmazeUrl = `${base}/tvmaze`; config.art.tmdbImages = `${base}/img`
  try {
    db.prepare(`INSERT INTO releases (torrent_id, series_id, series, tvdb_id, group_name, season, episode, episode_end, is_pack, info_hash, fetched_at, seeders, codec) VALUES (7001, 70, 'Pic Show', 700, 'Pic Show - Season 1', 1, NULL, NULL, 1, 'pp', 0, 5, 'H.264')`).run()
    db.prepare('INSERT INTO series_sync VALUES (70, 0)').run()
    db.prepare(`INSERT INTO series_net (series_id, fetched_at, lang, season_counts, ver) VALUES (70,0,'en','{}',3)`).run()
    catalogChanged()
    await queueEpisodeInfo(70)
    const info = episodeInfoFor(70)
    assert.equal(info.get('1|1')!.still, `${base}/img/w500/one.jpg`)          // TMDB's own
    assert.equal(info.get('1|2')!.still, 'https://static.tvmaze.com/two.jpg')  // from TVmaze
    assert.equal(info.get('1|2')!.name, 'Two')                                // TMDB's text is kept
    assert.equal(info.get('1|3')!.still, `${base}/img/w500/ep3.jpg`)           // TMDB's other images
    assert.equal(info.get('1|4')!.still, null)                                // nobody has one: the show's artwork stands in at display time
  } finally { Object.assign(config.tmdb, { apiUrl: old.api, apiKey: old.key }); config.art.tvmazeUrl = old.tv; config.art.tmdbImages = old.img; srv.close() }
})

test('downloads folder: removal leaves no empty folders behind, and never touches anything else', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { tidyAfterRemoval } = await import('../src/folder.ts')
  const root = mkdtempSync(join(tmpdir(), 'flix-dl-'))
  const old = config.downloadDir; config.downloadDir = root
  try {
    mkdirSync(join(root, 'Show.S01.1080p', 'Subs'), { recursive: true })           // emptied by the engine: only folders left
    mkdirSync(join(root, 'Mine'), { recursive: true }); writeFileSync(join(root, 'Mine', 'notes.txt'), 'x') // somebody else's file in the way
    mkdirSync(join(root, 'a'.repeat(40), 'Old.Show.S01'), { recursive: true })    // the old <hash>/<name> layout
    tidyAfterRemoval({ save_path: root, name: 'Show.S01.1080p', content_path: join(root, 'Show.S01.1080p') })
    assert.equal(existsSync(join(root, 'Show.S01.1080p')), false)
    tidyAfterRemoval({ save_path: root, name: 'Mine', content_path: join(root, 'Mine') })
    assert.equal(existsSync(join(root, 'Mine', 'notes.txt')), true, 'a folder with files in it is not ours to remove')
    tidyAfterRemoval({ save_path: join(root, 'a'.repeat(40)), name: 'Old.Show.S01', content_path: join(root, 'a'.repeat(40), 'Old.Show.S01') })
    assert.equal(existsSync(join(root, 'a'.repeat(40))), false, 'the empty hash folder goes with it')
    assert.equal(existsSync(root), true, 'the Downloads folder itself stays')
    tidyAfterRemoval({ save_path: root, name: '..', content_path: root })
    assert.equal(existsSync(root), true)
  } finally { config.downloadDir = old }
})

test('low storage: the larger of 10 GB and 10% is kept free; automatic downloads stop at 10% free and respect their limits', async () => {
  const { freeFloor, assertSpace } = await import('../src/health.ts')
  const { autoBlocked } = await import('../src/autodl.ts')
  const { db } = await import('../src/db.ts')
  assert.equal(freeFloor({ total: 1e12 }), 1e11)  // 10% of 1 TB beats 10 GB
  assert.equal(freeFloor({ total: 5e10 }), 10 * 1073741824)  // on a small disk the 10 GB floor applies (binary GB, as shown)
  const keep = { ...config.auto }, pct = config.minFreePct, gbMin = config.minFreeGb
  config.minFreePct = 0; config.minFreeGb = 0; config.auto.pausePct = 0
  // The floor the person asked about: it used to hold the next episode back at 25% free, which is nowhere near full.
  if (process.env.AUTO_PAUSE_FREE_PCT === undefined) assert.equal(keep.pausePct, 10, 'prefetch pauses at 10% free, not 25%')
  try {
    const u = createUser('autoann', 'password123', false).id
    assert.equal(autoBlocked(u, 1e6), null)
    config.auto.enabled = false; assert.match(autoBlocked(u, 1)!, /off/); config.auto.enabled = true
    config.auto.pausePct = 101; assert.match(autoBlocked(u, 1)!, /pauses below 101%/); config.auto.pausePct = 0
    // The byte rule, which a percentage cannot express: with the pause off and no floor, a file larger than the entire
    // free space is still refused. On a small disk 10% free can be less than one episode, and this is what catches it.
    assert.match(autoBlocked(u, 1e15)!, /would not fit/)
    const ins = db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, auto) VALUES (?,?,?,?,?,1)`)
    db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, info_hash, fetched_at, size) VALUES (8001, 80, 'A', 'A - S01E01', 'x1', 0, 30000000)`).run()
    db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at) VALUES (8001, 'x1', 'active', 0)`).run()
    const t = Math.floor(Date.now() / 1000)
    ins.run(u, 8001, 0, t, t)
    assert.equal(autoBlocked(u, 25e6), null, 'no size budget: only whole episodes per person are counted')
    for (let i = 1; i < config.auto.perUser; i++) ins.run(u, 8001, i, t, t)
    assert.match(autoBlocked(u, 1)!, /enough lined up/)
    db.prepare('UPDATE interests SET updated_at = ? WHERE user_id = ?').run(t - (config.auto.expireDays + 1) * 86400, u)
    assert.equal(autoBlocked(u, 1), null, 'a week untouched and it no longer counts')
    const { pendingViewers } = await import('../src/retention.ts')
    assert.deepEqual(pendingViewers(8001), [], 'and no longer holds the torrent')
  } finally { config.minFreePct = pct; config.minFreeGb = gbMin; Object.assign(config.auto, keep) }
})

test('a torrent downloaded by hand is kept until somebody has watched it', async () => {
  const { whyKept } = await import('../src/retention.ts')
  const { db } = await import('../src/db.ts')
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, info_hash, fetched_at, size) VALUES (8101, 81, 'B', 'B - S01E01', 'x2', 0, 1000)`).run()
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at, origin) VALUES (8101, 'x2', 'active', 0, 'adopted')`).run()
  const done = { uploaded: 5000, total_size: 1000, seeding_time: 200 * 3600, downloaded: 0, amount_left: 0 } as any // seeding goal met, and the engine counts nothing downloaded here
  const k = whyKept(done, 8101)
  assert.equal(k.deletable, false); assert.match(k.reasons[0], /outside Flix/)
  const u = createUser('watcher', 'password123', false).id
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,8101,0,1,1,1)`).run(u)
  const others = (db.prepare('SELECT id FROM users WHERE id != ?').all(u) as { id: number }[]).map((r) => r.id)
  if (others.length) assert.match(whyKept(done, 8101).reasons.join(' '), /not yet watched by everyone who can/, 'one viewer is not enough while others could watch it')
  for (const o of others) db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,8101,0,1,1,1)`).run(o)
  assert.equal(whyKept(done, 8101).deletable, true, 'everyone who can watch it has, and it is seeded: now it goes like any other')
})

test('a torrent waits only for the users whose ratings let them watch it', async () => {
  const { unwatchedEligible } = await import('../src/retention.ts')
  const { db } = await import('../src/db.ts')
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, info_hash, fetched_at, size) VALUES (8201, 82, 'M', 'M - S01E01', 'x3', 0, 1000)`).run()
  db.prepare(`INSERT OR REPLACE INTO series_meta (series_id, rating, source, fetched_at) VALUES (82, 'TV-MA', 'imdb', 0)`).run()
  const kid = createUser('kidtest', 'password123', false, ['TV-Y']).id
  const adult = createUser('adulttest', 'password123', false).id
  const waiting = unwatchedEligible(8201)
  assert.ok(!waiting.includes('kidtest'), 'a user who may not see TV-MA is not waited for')
  assert.ok(waiting.includes('adulttest'))
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, released_at) VALUES (?,8201,0,1,1,1)`).run(adult)
  assert.ok(!unwatchedEligible(8201).includes('adulttest'), 'releasing it counts as done')
  void kid
  const { holdersOf } = await import('../src/retention.ts')
  const held = holdersOf(8201).map((h) => h.name)
  assert.ok(held.includes('adulttest') === false && !held.includes('kidtest'), 'released, or not allowed: holds nothing')
  assert.ok(held.length > 0 || unwatchedEligible(8201).length === 0, 'everyone else allowed to watch it holds it, not only whoever pressed play')
  assert.ok(holdersOf(8201).every((h) => h.state === 'unwatched'))
})

test('storage graph: a year of daily points that rise and fall as downloads come and go, real samples taking over once recorded', async () => {
  const { db } = await import('../src/db.ts')
  const { storageHistory, recordStorage } = await import('../src/storage.ts')
  db.exec('DELETE FROM downloads; DELETE FROM storage_samples') // earlier tests left theirs
  const day = 86400, at = Math.floor(Date.UTC(2026, 5, 15, 12) / 1000)
  const rel = db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, info_hash, fetched_at, size) VALUES (?,?,?,?,?,0,?)`)
  const dl = db.prepare(`INSERT INTO downloads (torrent_id, info_hash, state, added_at, removed_at) VALUES (?,?,?,?,?)`)
  rel.run(987002, 95, 'G', 'G - S01E01', 'g1', 10e9); dl.run(987002, 'g1', 'removed', at - 200 * day, at - 100 * day)   // 10 GB for 100 days, then cleared
  rel.run(9502, 96, 'H', 'H - S01E01', 'g2', 4e9); dl.run(9502, 'g2', 'active', at - 50 * day, null)               // 4 GB since, still there
  const h = storageHistory(at)
  assert.equal(h.points.length, 365); assert.equal(h.since, null)
  const near = (d: number) => h.points.reduce((b, p) => (Math.abs(p[0] - (at - d * day)) < Math.abs(b[0] - (at - d * day)) ? p : b))[1]
  assert.equal(near(300), 0); assert.equal(near(150), 10e9); assert.equal(near(75), 0); assert.equal(near(10), 4e9)
  assert.ok(h.points.every((p, i) => i === 0 || p[0] > h.points[i - 1][0]), 'in time order')
  db.prepare('INSERT INTO storage_samples (ts, bytes) VALUES (?,?)').run(at - 2 * day, 6e9)
  const real = storageHistory(at)
  assert.equal(real.since, at - 2 * day)
  assert.equal(real.points.at(-1)![1], 6e9, 'measured numbers win from the first sample on')
  assert.equal(real.points.find((p) => p[0] > at - 40 * day && p[0] < at - 30 * day)![1], 4e9, 'earlier days stay estimated')
  recordStorage(1)
})

test('held by: who keeps a torrent on disk, each hold lapsing if they never come back', async () => {
  const { holdersOf } = await import('../src/retention.ts')
  const { db, now } = await import('../src/db.ts')
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, info_hash, fetched_at, size) VALUES (9701, 97, 'K', 'K - S01E01', 'k1', 0, 1000)`).run()
  const a = createUser('holda', 'password123', false).id, b = createUser('holdb', 'password123', false).id, c = createUser('holdc', 'password123', false).id, d = createUser('holdd', 'password123', false).id
  const t = now(), ins = db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, position, auto, watched_at, released_at) VALUES (?,9701,?,?,?,?,?,?,?)`)
  ins.run(a, 0, t, t - 3 * 86400, 600, 0, null, null)            // partway through
  ins.run(b, 0, t, t, 0, 0, null, null)                           // lined up
  ins.run(c, 0, t, t, 0, 1, null, null)                           // fetched ahead of time
  ins.run(d, 0, t, t - 40 * 86400, 600, 0, null, null)            // gave up 40 days ago: lapsed
  ins.run(d, 1, t, t, 0, 0, t, null)                              // finished: not a hold
  const h = holdersOf(9701)
  const ours = h.filter((x) => x.name.startsWith('hold'))
  assert.deepEqual(ours.map((x) => [x.name, x.state]), [['holda', 'partway'], ['holdb', 'queued'], ['holdc', 'ahead']], 'holdd finished it, so holds nothing')
  assert.ok(h.filter((x) => !x.name.startsWith('hold')).every((x) => x.state === 'unwatched' && x.lapsesAt === null), 'everyone else who can watch it and has not holds it too')
  assert.ok(h.length > ours.length, 'including accounts that never pressed play')
  assert.ok(ours[0].lapsesAt! > t && ours[0].lapsesAt! <= t + 27 * 86400, 'a hold has an end date')
  assert.ok(ours[2].lapsesAt! <= t + config.auto.expireDays * 86400 + 5, 'ahead-of-time holds lapse sooner')
})

const { addRefusal } = await import('../src/qb.ts')

test('add response: qBittorrent 5 JSON with failure_count 0 is a success, not a refusal', () => {
  // This exact body is what 5.0.x answers; /fail/i used to match "failure_count":0.
  const ok = '{"added_torrent_ids":["85b7c049416b96b4611bc7e75cbb1a5c7908af1b"],"success_count":1,"failure_count":0,"pending_count":0}'
  assert.equal(addRefusal(true, ok), null)
  assert.equal(addRefusal(true, '{"success_count":0,"failure_count":0,"pending_count":1}'), null) // queued
})

test('add response: real refusals are still refusals', () => {
  assert.equal(addRefusal(true, 'Fails.'), 'Fails.')
  assert.equal(addRefusal(true, '{"success_count":0,"failure_count":1,"pending_count":0}'), '{"success_count":0,"failure_count":1,"pending_count":0}')
  assert.equal(addRefusal(false, 'Forbidden'), 'Forbidden')
  assert.equal(addRefusal(false, ''), 'HTTP error')
})

test('add response: the older plain-text and empty replies are accepted', () => {
  assert.equal(addRefusal(true, 'Ok.'), null)
  assert.equal(addRefusal(true, ''), null)
  assert.equal(addRefusal(true, 'not json at all'), null)
})

test('taste: thumbs steer genres and hide downvoted shows, but the newest still lead', async () => {
  const { tasteOf, tasteSort } = await import('../src/taste.ts')
  const { db, now } = await import('../src/db.ts')
  const genres: Record<number, string[]> = { 1: ['Comedy'], 2: ['Comedy'], 3: ['Horror'], 4: ['Horror'] }
  const u = createUser('taster', 'password123', false).id
  db.prepare('INSERT INTO votes (user_id, series_id, vote, voted_at) VALUES (?,?,?,?)').run(u, 1, 1, now())
  db.prepare('INSERT INTO votes (user_id, series_id, vote, voted_at) VALUES (?,?,?,?)').run(u, 3, -1, now() - 5)
  const t = tasteOf(u, (id) => genres[id] ?? [])
  assert.deepEqual([...t.hidden], [3])
  assert.equal(t.lastLiked, 1)
  assert.ok(t.fit(['Comedy']) > 0 && t.fit(['Horror']) < 0 && t.fit(['Drama']) === 0)
  const row = (id: number) => ({ id, genres: genres[id] })
  // Newest first: 4 (Horror, disliked genre), then 2 (Comedy). A liked genre lifts a show one place, not ten.
  assert.deepEqual(tasteSort([row(4), row(2)], t).map((r) => r.id), [2, 4])
  const many = [row(4), ...Array.from({ length: 40 }, (_, i) => ({ id: 100 + i, genres: ['Comedy'] })), row(2)]
  assert.equal(tasteSort(many, t, 30).at(-1)!.id, 2, 'beyond the freshest window nothing is promoted')
  assert.equal(tasteSort([row(4), row(2)], undefined).map((r) => r.id).join(), '4,2', 'no taste, no change')
})

test('leaving soon: a seeded, finished pack nobody else opened leaves after the window; playing it stops the clock', async () => {
  const { updateLeaving, unwatchedEligible, leavingSoonFor, pendingViewers } = await import('../src/retention.ts')
  const { db, now } = await import('../src/db.ts')
  const watcher = createUser('lv_watcher', 'password123', false).id
  const sleeper = createUser('lv_sleeper', 'password123', false)
  const tid = 9100
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, is_pack, info_hash, fetched_at) VALUES (?,?,?,?,1,?,?)`).run(tid, 9100, 'Leaving Show', 'S01', 'abc', now())
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, added_at) VALUES (?,?,?)`).run(tid, 'abc', now() - 1e6)
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,0,?,?,?)`).run(watcher, tid, now(), now(), now())
  const seeded = { amount_left: 0, uploaded: 2, total_size: 1, seeding_time: 0 }
  assert.equal(updateLeaving(tid, { ...seeded, uploaded: 0 }), null, 'seed rule not met: no clock')
  assert.equal(updateLeaving(tid, { ...seeded, amount_left: 5 }), null, 'still downloading: no clock')
  const at = updateLeaving(tid, seeded)
  assert.ok(at && at > now(), 'clock starts')
  assert.ok(unwatchedEligible(tid).includes('lv_sleeper'), 'still held during the window')
  assert.ok(leavingSoonFor(sleeper).some((r) => r.torrentId === tid), 'shown on the sleeper\'s Home')
  db.prepare('UPDATE downloads SET leaving_at = ? WHERE torrent_id = ?').run(now() - 1, tid)
  assert.ok(!unwatchedEligible(tid).includes('lv_sleeper'), 'window over: the sleeper no longer holds it')
  assert.ok(updateLeaving(tid, seeded)! <= now(), 'expired clock is left in place, not restarted')
  // The sleeper presses play: that holds the pack and stops the clock; finishing it restarts nothing because nobody is left untouched.
  db.prepare('INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at) VALUES (?,?,0,?,?)').run(sleeper.id, tid, now(), now())
  assert.deepEqual(pendingViewers(tid), ['lv_sleeper'])
  assert.equal(updateLeaving(tid, seeded), null, 'someone is playing it: the clock stops')
})

test('leaving soon also covers single episodes; a pack counts as done only once every episode is', async () => {
  const { updateLeaving, unwatchedEligible } = await import('../src/retention.ts')
  const { db, now } = await import('../src/db.ts')
  const a = createUser('lv2_a', 'password123', false).id
  createUser('lv2_b', 'password123', false)
  const seeded = { amount_left: 0, uploaded: 2, total_size: 1, seeding_time: 0 }
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, is_pack, info_hash, fetched_at) VALUES (9200, 9200, 'Ep Show', 'S01E01', 0, 'ep1', ?)`).run(now())
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, added_at) VALUES (9200, 'ep1', ?)`).run(now() - 1e6)
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?, 9200, 0, ?, ?, ?)`).run(a, now(), now(), now())
  assert.ok(updateLeaving(9200, seeded), 'a single episode gets the window too')

  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, is_pack, info_hash, fetched_at) VALUES (9201, 9201, 'Pack Show', 'Season 1', 1, 'pk1', ?)`).run(now())
  db.prepare(`INSERT INTO pack_files (torrent_id, idx, path, size, season, episode) VALUES (9201, 0, 'e1.mkv', 1, 1, 1), (9201, 1, 'e2.mkv', 1, 1, 2)`).run()
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?, 9201, 0, ?, ?, ?)`).run(a, now(), now(), now())
  assert.ok(unwatchedEligible(9201).includes('lv2_a'), 'one episode of two watched: not done with the pack')
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?, 9201, 1, ?, ?, ?)`).run(a, now(), now(), now())
  assert.ok(!unwatchedEligible(9201).includes('lv2_a'), 'both watched: done')
})

test('a show watched through and then deleted stays finished, so it is not recommended again', async () => {
  const { finishedShows } = await import('../src/finished.ts')
  const { db, now } = await import('../src/db.ts')
  // The suite's database is a real file and is not rebuilt between runs, so rows left by an earlier run collide with the
  // UNIQUE keys here. Clearing them first is what makes this test runnable twice.
  for (const id of [987001, 987002]) {
    db.prepare('DELETE FROM interests WHERE torrent_id = ?').run(id)
    db.prepare('DELETE FROM downloads WHERE torrent_id = ?').run(id)
    db.prepare('DELETE FROM releases WHERE torrent_id = ?').run(id)
  }
  const u = createUser('fin_gone', 'password123', false).id
  // Watched to the end, then cleaned up: the download row is what the sweeper leaves behind (state 'removed'). The episode
  // list is built from what is on disk, so it reports nothing at all for this show -- the old test could not see it, which is
  // why the show came back under Recommended the moment its files went.
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, is_pack, info_hash, fetched_at) VALUES (?,?,?,?,0,?,?)`).run(987001, 987001, 'Gone Show', 'S01E01', 'g1', now())
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, added_at, state, removed_at) VALUES (?,?,?, 'removed', ?)`).run(987001, 'g1', now() - 1e6, now())
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,0,?,?,?)`).run(u, 987001, now(), now(), now())
  assert.ok(finishedShows(u).has(987001), 'watched then deleted: still finished')

  // On disk and half watched: not finished, so still worth recommending.
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, is_pack, info_hash, fetched_at) VALUES (?,?,?,?,0,?,?)`).run(987002, 987002, 'Half Show', 'S01E01', 'h1', now())
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, added_at, state) VALUES (?,?,?, 'active')`).run(987002, 'h1', now())
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, position) VALUES (?,?,0,?,?,?)`).run(u, 987002, now(), now(), 600)
  assert.ok(!finishedShows(u).has(987002), 'half watched: still recommendable')

  // One person finishing a show says nothing about what anyone else has seen.
  const other = createUser('fin_other', 'password123', false).id
  assert.ok(!finishedShows(other).has(987001), 'finished by one person, not by another')
})

test('a finished show comes back when a later episode or season turns up, and not for a copy of what was watched', async () => {
  const { finishedShows, returningShows, RETURN_DAYS } = await import('../src/finished.ts')
  const { db, now } = await import('../src/db.ts')
  const ids = [987101, 987102, 987103, 987104, 987105, 987106]
  for (const id of ids) {
    db.prepare('DELETE FROM interests WHERE torrent_id = ?').run(id)
    db.prepare('DELETE FROM downloads WHERE torrent_id = ?').run(id)
    db.prepare('DELETE FROM releases WHERE torrent_id = ?').run(id)
  }
  const u = createUser('fin_back', 'password123', false).id
  const sid = 987101, t = now()
  const rel = (tid: number, season: number, episode: number | null, time: number, pack = 0, seeders = 5, dead: number | null = null) =>
    db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, episode, is_pack, info_hash, time, seeders, dead_at, fetched_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(tid, sid, 'Back Show', 'x', season, episode, pack, 'h' + tid, time, seeders, dead, t)
  // Watched S01E01 and S01E02 a day ago, then deleted.
  rel(987101, 1, 1, t - 10 * 86400); rel(987102, 1, 2, t - 9 * 86400)
  for (const tid of [987101, 987102]) {
    db.prepare(`INSERT INTO downloads (torrent_id, info_hash, added_at, state, removed_at) VALUES (?,?,?, 'removed', ?)`).run(tid, 'h' + tid, t - 1e6, t)
    db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,0,?,?,?)`).run(u, tid, t, t, t - 86400)
  }
  assert.ok(finishedShows(u).has(sid), 'finished')
  assert.equal(returningShows(u).size, 0, 'nothing new: stays hidden')

  // A fresh copy of an episode already watched, and a season pack of the season watched: not new.
  rel(987103, 1, 2, t - 3600); rel(987104, 1, null, t - 3600, 1)
  assert.ok(!returningShows(u).has(sid), 'a re-upload or a pack of the watched season does not bring it back')

  // The next episode, but nobody seeds it: nothing to play, so not back yet.
  rel(987105, 1, 3, t - 1800, 0, 0)
  assert.ok(!returningShows(u).has(sid), 'an unseeded new episode does not bring it back')

  // A new season, seeded: back, until it is RETURN_DAYS old.
  rel(987106, 2, null, t - 600, 1)
  assert.equal(returningShows(u).get(sid), t - 600, 'a new season brings it back')
  assert.ok(!returningShows(u, finishedShows(u), t + RETURN_DAYS * 86400).has(sid), 'and it drops away again after RETURN_DAYS')

  // Someone who never watched it is not told it has new episodes.
  assert.ok(!returningShows(createUser('fin_back_other', 'password123', false).id).has(sid))
})

test('the leaving-soon prompt: "Keep it" stops the clock, "Let it go" counts as done for a whole pack', async () => {
  const { updateLeaving, unwatchedEligible, leavingSoonFor, keepFor, letGoFor } = await import('../src/retention.ts')
  const { db, now } = await import('../src/db.ts')
  const watcher = createUser('lp_watcher', 'password123', false).id
  const chooser = createUser('lp_chooser', 'password123', false)
  const tid = 9300
  const seeded = { amount_left: 0, uploaded: 2, total_size: 1, seeding_time: 0 }
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, is_pack, info_hash, fetched_at) VALUES (?,?,?,?,1,?,?)`).run(tid, 9300, 'Prompt Show', 'Season 1', 'pk', now())
  db.prepare(`INSERT INTO downloads (torrent_id, info_hash, added_at) VALUES (?,?,?)`).run(tid, 'pk', now() - 1e6)
  db.prepare(`INSERT INTO pack_files (torrent_id, idx, path, size, season, episode) VALUES (?,0,'e1.mkv',1,1,1),(?,1,'e2.mkv',1,1,2)`).run(tid, tid)
  db.prepare(`INSERT INTO interests (user_id, torrent_id, file_index, created_at, updated_at, watched_at) VALUES (?,?,0,?,?,?)`).run(watcher, tid, now(), now(), now())
  assert.ok(updateLeaving(tid, seeded), 'the clock runs')
  assert.ok(leavingSoonFor(chooser).some((r) => r.torrentId === tid), 'the chooser is offered it')

  // Keep it: holds every episode, so the clock stops and it drops out of the prompt.
  keepFor(chooser.id, tid)
  assert.equal(updateLeaving(tid, seeded), null, 'kept: clock stopped')
  assert.ok(!leavingSoonFor(chooser).some((r) => r.torrentId === tid), 'no longer offered once kept')

  // Let it go: done with every episode without watching one, so this person no longer holds it.
  letGoFor(chooser.id, tid)
  assert.ok(!unwatchedEligible(tid).includes('lp_chooser'), 'counted as done despite never watching')
  assert.ok(updateLeaving(tid, seeded), 'the clock can run again for whoever is left')

  // Changed their mind: keeping it again clears the release and holds it once more.
  keepFor(chooser.id, tid)
  assert.ok(unwatchedEligible(tid).includes('lp_chooser'), 'released then kept again: holding it')
  assert.equal(updateLeaving(tid, seeded), null, 'and the clock stops again')
})

test('storage forecast: days left at the recent pace, none when flat', async () => {
  const { fullInDays } = await import('../src/storage.ts')
  const D = 86400
  assert.equal(fullInDays([[0, 0], [14 * D, 14e9]], 10e9), 10, '1 GB a day, 10 GB of room')
  assert.equal(fullInDays([[0, 5e9], [14 * D, 5e9]], 10e9), null)
  assert.equal(fullInDays([[0, 0], [2 * D, 2e9]], 10e9), null, 'too little history')
})

test('one screen: the better preset is the default and only one encode runs at a time', async () => {
  // Brian runs one television, so the box can afford balanced (veryfast, crf 20, 6500k) rather than economy.
  assert.equal(config.transcode.profile, 'balanced', 'balanced is the default picture quality')
  assert.equal(config.transcode.maxJobs, 1, 'one encode at a time on four cores')
})

test('nothing above 1080p is ever served or saved', async () => {
  const { tierOf } = await import('../src/pick.ts')
  assert.equal(tierOf('2160p'), 3, '4K is the last resort, never preferred')
  assert.equal(tierOf('1080p'), 0)
  // The 1080 line is about the second full file the box writes (the HLS output and the saved MP4). It is NOT a rule about
  // direct play: a 4K file this box hands over untouched costs it nothing, and refusing it produced the false "would need
  // converting" message. See the directPlay tests below.
  const { readFileSync } = await import('node:fs')
  const t = readFileSync(new URL('../src/transcode.ts', import.meta.url), 'utf8')
  assert.match(t, /Math\.min\(p\.height \?\? 720, 1080, maxH \|\| 1080\)/, 'the HLS output is clamped to 1080p (or the smaller size asked for)')
  const o = readFileSync(new URL('../src/offline.ts', import.meta.url), 'utf8')
  assert.match(o, /scale=-2:1080/, 'the saved MP4 is scaled to 1080p')
})

test('direct play is the container, the codec and the colour layout -- never the resolution', async () => {
  const { directPlay } = await import('../src/transcode.ts')
  const f = (o: Record<string, unknown>) => o as any
  // The fault this fixed: a 4K H.264 MP4 is playable as it is on a 4K television, and said "would need converting" before.
  assert.equal(directPlay(f({ container: 'mov,mp4,m4a,3gp,3g2,mj2', videoCodec: 'h264', height: 2160, pixFmt: 'yuv420p' })), true, 'a 4K H.264 MP4 plays as it is')
  assert.equal(directPlay(f({ container: 'webm', videoCodec: 'vp9', height: 2160, pixFmt: 'yuv420p' })), true, 'a 4K VP9 WebM plays as it is')
  // ffprobe reports an MKV as "matroska,webm": the container check matches webm, and Chromium demuxes matroska, so an MKV
  // whose picture it can decode is handed over untouched rather than being push through a multi-gigabyte repack.
  assert.equal(directPlay(f({ container: 'matroska,webm', videoCodec: 'h264', height: 2160, pixFmt: 'yuv420p' })), true, 'an MKV the player demuxes plays as it is')
  // Codecs outside the box's own list need the player to say it decodes them: only the device knows about its decoder.
  assert.equal(directPlay(f({ container: 'mov,mp4', videoCodec: 'hevc', height: 1080, pixFmt: 'yuv420p' })), false, 'HEVC is not assumed')
  assert.equal(directPlay(f({ container: 'mov,mp4', videoCodec: 'hevc', height: 2160, pixFmt: 'yuv420p' }), new Set(['hevc'])), true, 'a player with an HEVC decoder gets the 4K HEVC file as it is')
  // A picture that is not 4:2:0 8-bit needs a conversion, which is turned off -- and saying so is the truth.
  assert.equal(directPlay(f({ container: 'mov,mp4', videoCodec: 'h264', height: 1080, pixFmt: 'yuv420p10le' })), false, '10-bit H.264 cannot be played as it is')
  assert.equal(directPlay(f({ container: 'avi', videoCodec: 'h264', height: 1080, pixFmt: 'yuv420p' })), false, 'an AVI is not a container a browser takes')
})

test('the sound decides too: an E-AC-3 MKV is repacked, never handed over silent', async () => {
  const { directPlay, audioDirect } = await import('../src/transcode.ts')
  const f = (o: Record<string, unknown>) => o as any
  // 0.3.48 began asking directPlay() alone for play info, dropping the audio test that used to sit on p.direct. Every
  // AMZN WEB-DL on this box is an MKV (container reads "matroska,webm", which passes) of H.264 with E-AC-3 sound, which no
  // browser decodes: the episode played with a picture and no sound at all. This is that fault, pinned.
  const eac3Mkv = f({ container: 'matroska,webm', videoCodec: 'h264', height: 1080, pixFmt: 'yuv420p', audioCodec: 'eac3' })
  assert.equal(directPlay(eac3Mkv), true, 'the picture and container of that file are fine on their own')
  assert.equal(audioDirect(eac3Mkv), false, 'but its sound is not, so the two together are not a direct play')
  assert.equal(directPlay(eac3Mkv) && audioDirect(eac3Mkv), false, 'the eac3 MKV must go to the MP4 repack, which carries AAC')
  // Every codec a page does not decode, not just the one that was reported.
  for (const codec of ['eac3', 'ac3', 'dts', 'truehd', 'flac', 'mlp']) {
    assert.equal(audioDirect(f({ audioCodec: codec })), false, `${codec} is not decoded in the page, so it cannot be served raw`)
  }
  // What is decoded stays as it is: these are the codecs every browser plays.
  for (const codec of ['aac', 'mp3', 'opus', 'vorbis']) {
    assert.equal(audioDirect(f({ audioCodec: codec })), true, `${codec} plays as it is`)
  }
  assert.equal(audioDirect(f({})), true, 'a file with no audio track is not a reason to repack')
  // The exception that matters for a television: a device that says it decodes E-AC-3 (Android TV passes it through) keeps
  // the untouched file instead of being given a stereo downmix it did not need.
  assert.equal(audioDirect(f({ audioCodec: 'eac3' }), new Set(['eac3'])), true, 'a player that reports E-AC-3 gets the file as it is')
  assert.equal(directPlay(eac3Mkv, new Set(['eac3'])) && audioDirect(eac3Mkv, new Set(['eac3'])), true, 'and that one is a direct play')
  // The regression itself: server.ts must ask both, not directPlay alone.
  const s = (await import('node:fs')).readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8')
  assert.match(s, /directPlay\(p, can\) && audioDirect\(p, can\)/, 'the play-info decision asks the sound as well as the picture')
})

test('a probe taken while the file was still arriving is asked again once it is complete', async () => {
  const { readFileSync } = await import('node:fs')
  const t = readFileSync(new URL('../src/transcode.ts', import.meta.url), 'utf8')
  // The cache used to keep the first answer for the life of the process, so a probe that ran against a half-downloaded file
  // (no height, no audio stream) decided how that episode played for ever.
  assert.match(t, /hit\.complete \|\| !opts\.complete/, 'a partial probe is not trusted once the file is complete')
  assert.match(t, /if \(v\) probes\.set\(key, \{ p, complete: !!opts\.complete \}\)/, 'a probe with no picture at all is not cached')
})

test('a file is only converted when it has to be, and then it simply is, on the CPU', async () => {
  const { needsEncode, MP4_CARRY, copyPictureFor, copyIntoTs } = await import('../src/transcode.ts')
  const base = { copyVideo: false, direct: false, hdr: false } as any
  assert.equal(needsEncode({ ...base, videoCodec: 'hevc' }), true, 'HEVC that cannot be copied needs an encode')
  assert.equal(needsEncode({ ...base, videoCodec: 'h264', copyVideo: true }), false, 'H.264 is copied, not encoded')
  assert.equal(needsEncode({ ...base, direct: true, videoCodec: 'h264' }), false, 'direct play needs nothing')
  assert.equal(needsEncode({ ...base, hdr: true, videoCodec: 'hevc' }), false, 'HDR is passed through, not encoded')
  assert.equal(MP4_CARRY.has('hevc'), true, 'HEVC can be carried in MP4 by a copy')
  // The picture is copied only for a player that decodes it: HEVC only when the device said so.
  assert.equal(copyPictureFor({ ...base, videoCodec: 'h264', pixFmt: 'yuv420p' }), true)
  assert.equal(copyPictureFor({ ...base, videoCodec: 'hevc', pixFmt: 'yuv420p' }), false, 'a player that cannot decode HEVC gets it converted')
  assert.equal(copyPictureFor({ ...base, videoCodec: 'hevc', pixFmt: 'yuv420p' }, new Set(['hevc'])), true)
  assert.equal(copyPictureFor({ ...base, videoCodec: 'h264', pixFmt: 'yuv420p10le' }), false, '10-bit H.264 is converted')
  assert.equal(copyIntoTs({ ...base, videoCodec: 'av1' }), false, 'AV1 does not go into a TS piece copied')
  const src = (await import('node:fs')).readFileSync(new URL('../src/offline.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /Flix is set never to convert the picture/, 'the saved copy no longer refuses to convert')
  const enc = (await import('node:fs')).readFileSync(new URL('../src/encode.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(enc, /TRANSCODE_GPU/, 'the GPU is used when the container has one, with no extra switch')
  const { pickEncoder, gpuPresent } = await import('../src/encode.ts')
  if (!gpuPresent()) assert.equal(await pickEncoder(true), 'libx264', 'no /dev/dri: x264 on the CPU')
})

test('nothing above 1080p is chosen: 4K is never picked while anything else is alive', async () => {
  const { pickRelease, convertCost } = await import('../src/pick.ts')
  const uhd = { torrent_id: 1, resolution: '2160p', codec: 'H.265', seeders: 50, size: 20e9, on_server: false }
  const hd = { torrent_id: 2, resolution: '1080p', codec: 'H.264', seeders: 3, size: 3e9, on_server: false }
  assert.equal(pickRelease([uhd, hd])?.torrent_id, 2, 'the 1080p H.264 wins over a well-seeded 4K')
  assert.equal(convertCost(uhd), 2)
  assert.equal(convertCost(hd), 0)
  // A 4K H.264 release is still 4K: the box streams 1080p, so it is not worth the extra download.
  assert.equal(convertCost({ resolution: '2160p', codec: 'H.264' }), 2)
})

test('copy-only: nothing that needs an encode is picked, so nothing is downloaded', async () => {
  const { pickRelease } = await import('../src/pick.ts')
  const { config } = await import('../src/config.ts')
  const was = config.transcode.mode
  config.transcode.mode = 'off'
  try {
    const hevc = { torrent_id: 1, resolution: '1080p', codec: 'H.265', seeders: 90, size: 8e9, on_server: false }
    const h264 = { torrent_id: 2, resolution: '720p', codec: 'H.264', seeders: 2, size: 2e9, on_server: false }
    assert.equal(pickRelease([hevc])?.torrent_id, undefined, 'an episode with only HEVC has no source at all')
    assert.equal(pickRelease([hevc, h264])?.torrent_id, 2, 'the H.264 copy is chosen over the better-seeded HEVC')
    const xvid = { torrent_id: 3, resolution: 'SD', codec: 'XViD', seeders: 99, size: 1e9, on_server: false }
    assert.equal(pickRelease([xvid, hevc]), undefined, 'XViD and HEVC both need an encode, so neither is downloaded')
  } finally { config.transcode.mode = was }
  // With conversions allowed, the old preference returns: the sharpest release wins again.
  config.transcode.mode = 'auto'
  try {
    const hevc = { torrent_id: 1, resolution: '1080p', codec: 'H.265', seeders: 90, size: 8e9, on_server: false }
    const h264 = { torrent_id: 2, resolution: '720p', codec: 'H.264', seeders: 2, size: 2e9, on_server: false }
    assert.equal(pickRelease([hevc, h264])?.torrent_id, 1, 'auto mode still takes the 1080p')
  } finally { config.transcode.mode = was }
})

test('copy-only is the default, so a fresh install never downloads something it must convert', async () => {
  const { config } = await import('../src/config.ts')
  assert.equal(config.transcode.mode, 'off')
})

test('an episode with no copy-playable release is left out, not crashed on', async () => {
  const { config } = await import('../src/config.ts')
  const was = config.transcode.mode
  config.transcode.mode = 'off'
  try {
    const { pickRelease } = await import('../src/pick.ts')
    // episodes.ts relies on this being undefined rather than throwing, which it guards for.
    assert.equal(pickRelease([{ torrent_id: 9, resolution: '1080p', codec: 'H.265', seeders: 5, size: 1, on_server: false }]), undefined)
    assert.ok(pickRelease([{ torrent_id: 10, resolution: '1080p', codec: 'H.264', seeders: 1, size: 1, on_server: false }]))
  } finally { config.transcode.mode = was }
})

test('a file that needs converting is converted, never refused with a line to read', async () => {
  const { readFileSync } = await import('node:fs')
  // 0.3.45-0.3.55 answered 'convert' with "converting is turned off" and the player showed it over a dead screen. The
  // download side still only fetches copies that play as they are (pick.ts); a file that needs it anyway just plays.
  const server = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(server, /mode: 'convert'/)
  assert.match(server, /const encode = !copyFor/)
  assert.match(server, /hls-x\/:a\/:file/, 'the converted cut has a route of its own')
  const app = ['app', 'player'].map((f) => readFileSync(new URL(`../public/${f}.js`, import.meta.url), 'utf8')).join('\n')
  assert.doesNotMatch(app, /info\.mode === 'convert'/)
})

test('the next pack file is enabled on TIME covered, so a 6.25 GB and a 3.2 GB episode both fire sensibly', () => {
  const GB = 1073741824
  // 20 minutes of a 43-minute episode: a bit under half the file (2.91 of 6.25 GB), so the next one starts with time in hand.
  assert.ok(Math.abs(coverBytes(6.25 * GB, 2580) / GB - 2.907) < 0.01)
  // The same 43 minutes in a smaller file needs proportionally fewer bytes, which is the point of measuring time and not percent.
  assert.ok(Math.abs(coverBytes(3.2 * GB, 2580) / GB - 1.488) < 0.01)
  // An episode shorter than the cover window is covered by the whole file, never more than it.
  assert.equal(coverBytes(0.8 * GB, 900), 0.8 * GB)
  // Nothing known about the length: the file has to be complete.
  assert.equal(coverBytes(6.25 * GB, null), 6.25 * GB)
  assert.equal(coverBytes(6.25 * GB, 0), 6.25 * GB)
})

test('a pack file is placed by the pack\'s own file list, so the episode after it is found whatever the file is called', async () => {
  const { episodeOfFile } = await import('../src/episodes.ts')
  const { db, now } = await import('../src/db.ts')
  const u = createUser('ep_next', 'password123', false).id
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, label, is_pack, info_hash, fetched_at) VALUES (9400, 9400, 'Untagged', 'Season 2', 2, 'Season 2', 1, 'ut', ?)`).run(now())
  // No tag in the name (numbered by place), a 2x03 tag, and an unpadded S2E4: none of them is the "S02E0n" the episodes are labelled by.
  db.prepare(`INSERT INTO pack_files (torrent_id, idx, path, size, season, episode) VALUES (9400,0,'Show/one.mkv',1,2,1),(9400,1,'Show/Show.2x03.mkv',1,2,3),(9400,2,'Show/Show.S2E4.mkv',1,2,4)`).run()
  for (const [i, name] of [[0, 'Show/one.mkv'], [1, 'Show/Show.2x03.mkv'], [2, 'Show/Show.S2E4.mkv']] as const)
    db.prepare('INSERT INTO interests (user_id, torrent_id, file_index, file_name, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(u, 9400, i, name, now(), now())
  assert.deepEqual(episodeOfFile(u, 9400, 0), { seriesId: 9400, season: 2, label: 'S02E01' })
  assert.deepEqual(episodeOfFile(u, 9400, 1), { seriesId: 9400, season: 2, label: 'S02E03' })
  assert.deepEqual(episodeOfFile(u, 9400, 2), { seriesId: 9400, season: 2, label: 'S02E04' })
  assert.equal(episodeOfFile(u, 9400, 7), null, 'a file the pack list does not know is not the pack\'s "Season 2"')
  db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, season, episode, label, is_pack, info_hash, fetched_at) VALUES (9401, 9400, 'Untagged', 'S02E05', 2, 5, 'S02E05', 0, 'ut5', ?)`).run(now())
  assert.deepEqual(episodeOfFile(u, 9401, 0), { seriesId: 9400, season: 2, label: 'S02E05' }, 'a single episode is its own label')
})

test('torrentFiles leaves out BEP 47 padding files, so pack indexes match qBittorrent\'s', () => {
  const ben = (v: any): string => typeof v === 'number' ? `i${v}e` : typeof v === 'string' ? `${Buffer.byteLength(v)}:${v}` : Array.isArray(v) ? `l${v.map(ben).join('')}e`
    : `d${Object.keys(v).sort().map((k) => ben(k) + ben(v[k])).join('')}e`
  const t = Buffer.from(ben({ info: { name: 'S01', files: [{ length: 100, path: ['E01.mkv'] }, { length: 12, path: ['.pad', '12'], attr: 'p' }, { length: 200, path: ['E02.mkv'] }] } }))
  assert.deepEqual(torrentFiles(t), [{ path: 'S01/E01.mkv', size: 100 }, { path: 'S01/E02.mkv', size: 200 }])
})

test('the "never convert" switch saved in Settings survives a reload of the settings', async () => {
  const { setTranscodeMode, loadSettings } = await import('../src/settings.ts')
  const { db } = await import('../src/db.ts')
  const was = config.transcode.mode
  try {
    setTranscodeMode('auto')
    config.transcode.mode = 'off' // what a restart used to come back with: the environment's default
    loadSettings()
    assert.equal(config.transcode.mode, 'auto')
    setTranscodeMode('off')
    loadSettings()
    assert.equal(config.transcode.mode, 'off')
  } finally { db.prepare(`DELETE FROM settings WHERE key = 'transcode_mode'`).run(); config.transcode.mode = was }
})

test('copy-only: a show with a download on the server stays listed even when its other releases need converting', async () => {
  const { unplayableSeries } = await import('../src/candidates.ts')
  const { catalogChanged } = await import('../src/seasons.ts')
  const { db, now } = await import('../src/db.ts')
  const was = config.transcode.mode
  config.transcode.mode = 'off'
  try {
    db.prepare(`INSERT INTO releases (torrent_id, series_id, series, group_name, codec, resolution, info_hash, fetched_at) VALUES (97500, 97500, 'Hevc Show', 'S01E01', 'H.265', '1080p', 'hv1', ?), (97501, 97500, 'Hevc Show', 'S01E02', 'H.265', '1080p', 'hv2', ?)`).run(now(), now())
    catalogChanged()
    assert.ok(unplayableSeries().has(97500), 'nothing playable and nothing on disk: hidden')
    db.prepare(`INSERT INTO downloads (torrent_id, info_hash, added_at) VALUES (97500, 'hv1', ?)`).run(now())
    catalogChanged()
    assert.ok(!unplayableSeries().has(97500), 'one episode on disk plays, so the show stays')
  } finally { config.transcode.mode = was }
})

const { bestEnglishSub } = await import('../src/transcode.ts')
test('CC uses one subtitle: full English (the default first), else an unlabelled one, never forced', () => {
  const s = (n: number, lang: string, forced = false, def = false) => ({ n, lang, forced, default: def })
  assert.equal(bestEnglishSub([s(0, 'spa'), s(1, 'eng', true), s(2, 'eng'), s(3, 'eng', false, true)])?.n, 3)
  assert.equal(bestEnglishSub([s(0, 'fre'), s(1, 'eng'), s(2, 'en')])?.n, 1)
  assert.equal(bestEnglishSub([s(0, 'und', true), s(1, 'und')])?.n, 1)
  assert.equal(bestEnglishSub([s(0, 'eng', true), s(1, 'spa')]), undefined)
})

test('a subtitle from the web: the one made for the same release first, and the next one when a download fails', async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { config } = await import('../src/config.ts')
  const { findOnlineSubs, bestOnlineSubVtt } = await import('../src/onlinesubs.ts')
  const was = { ...config.subs }, dir = config.dataDir, realFetch = globalThis.fetch
  Object.assign(config.subs, { openSubtitlesKey: 'k', openSubtitlesUrl: 'http://os.test' })
  config.dataDir = mkdtempSync(join(tmpdir(), 'flix-subs-'))
  const files: Record<string, string> = { 1: 'Show.S01E02.720p.HDTV.x264-OTHER', 2: 'Show.S01E02.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb', 3: 'Show.S01E02.1080p.AMZN.WEB-DL.H.264-NTb.SDH' }
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url)
    if (u.startsWith('http://os.test/subtitles?')) return Response.json({ data: Object.entries(files).map(([id, release]) => ({ attributes: { release, files: [{ file_id: +id }] } })) })
    if (u === 'http://os.test/download') return Response.json({ link: `http://dl.test/${JSON.parse(init.body).file_id}` })
    if (u === 'http://dl.test/2') return new Response('nope', { status: 500 })
    if (u.startsWith('http://dl.test/')) return new Response(`1\n00:00:01,000 --> 00:00:02,000\nfrom ${u.slice(-1)}\n`)
    throw new Error('unexpected ' + u)
  }) as typeof fetch
  try {
    const q = { series: 'Show', season: 1, episode: 2, imdb: null, release: 'Show.S01E02.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb.mkv' }
    assert.deepEqual((await findOnlineSubs(q)).map((s) => s.id), ['os:2', 'os:3', 'os:1'])
    const vtt = await bestOnlineSubVtt(q)
    assert.match(vtt ?? '', /from 3/, 'the matching release failed to download, so the next best one is used')
  } finally { Object.assign(config.subs, was); config.dataDir = dir; globalThis.fetch = realFetch }
})

// --- hardware encoding: Quick Sync on this box -------------------------------------------------------------
// Measured on the N95 on 2026-10-31: -c:v h264_qsv -global_quality 26 is rejected ("parameters not supported by the
// QSV runtime"), -low_power 1 with -b:v works, and a resize only happens on the GPU with -init_hw_device named. These
// hold that shape: an encoder that works at startup, and a chain that stops the 1080->720 scale eating the CPU.
test('the GPU encoder is probed in the order that works here, and low-power never asks for global_quality', async () => {
  const { probePlan } = await import('../src/encode.ts')
  const plan = probePlan()
  const first = plan[0]
  assert.equal(first.encoder, 'h264_qsv', 'Quick Sync is tried first')
  assert.equal(first.lowPower, true, 'low-power mode is what this chip takes')
  assert.equal(first.gpuScale, true, 'the resize is on the GPU')
  assert.ok(first.args.includes('-low_power') && first.args.includes('-b:v'), 'low-power mode is bitrate-driven')
  assert.ok(!first.args.includes('-global_quality'), 'low-power Quick Sync has no ICQ: asking for it was the bug')
  assert.ok(first.args.includes('-init_hw_device') && first.args.includes('-filter_hw_device'), 'a QSV upload needs the device named')
  // An older Intel: no low-power mode, but it does have ICQ, so that attempt stays behind the first one.
  const icq = plan.find((s) => s.encoder === 'h264_qsv' && !s.lowPower)
  assert.ok(icq && icq.args.includes('-global_quality'), 'the non-low-power attempt is still there before giving up')
  assert.ok(plan.indexOf(icq) > 0 && plan.indexOf(icq) < plan.findIndex((s) => s.encoder === 'h264_vaapi'), 'ICQ is tried before VAAPI, which is tried before x264')
  // Every rung ends in a null muxer: nothing is written, and eight frames of 640x360 cost nothing.
  for (const s of plan) assert.equal(s.args[s.args.length - 1], '-', `${s.encoder} probe writes to the null muxer`)
})

test('a low-power QSV encode names a bitrate; only ICQ-capable modes use global_quality', async () => {
  const { qsvCodecArgs, hwFilters, vaapiCodecArgs } = await import('../src/encode.ts')
  const lp = qsvCodecArgs({ lowPower: true, capped: false, rate: '3500k', buf: '7000k', quality: 22 })
  assert.ok(!lp.includes('-global_quality'), 'low-power: no ICQ, ever')
  assert.equal(lp[lp.indexOf('-b:v') + 1], '3500k', 'low-power: the profile rate is the quality')
  assert.equal(lp[lp.indexOf('-maxrate') + 1], '3500k')
  const icq = qsvCodecArgs({ lowPower: false, capped: false, rate: '3500k', buf: '7000k', quality: 22 })
  assert.equal(icq[icq.indexOf('-global_quality') + 1], '22', 'a chip with ICQ keeps the quality level')
  const capped = qsvCodecArgs({ lowPower: false, capped: true, rate: '1800k', buf: '3600k', quality: 22 })
  assert.ok(!capped.includes('-global_quality') && capped.includes('-b:v'), 'a slow-connection cut is capped either way')
  assert.equal(vaapiCodecArgs({ rated: true, capped: true, rate: '1800k', buf: '3600k', quality: 22 })[3], 'VBR')
})

test('the resize goes on the GPU when it can, and back to the ffmpeg expression when it cannot', async () => {
  const { hwFilters, uploadsFrames } = await import('../src/encode.ts')
  const qsv = hwFilters('h264_qsv', true, { w: 1280, h: 720 }, 'scale=-2:720')
  assert.deepEqual(qsv, ['format=nv12', 'hwupload=extra_hw_frames=64', 'vpp_qsv=w=1280:h=720'], 'QSV scales an uploaded frame')
  assert.equal(uploadsFrames(qsv), true, 'so the device has to be named before the input')
  const va = hwFilters('h264_vaapi', true, { w: 1280, h: 720 }, undefined)
  assert.equal(va[va.length - 1], 'scale_vaapi=w=1280:h=720')
  const cpu = hwFilters('h264_qsv', false, { w: 1280, h: 720 }, 'scale=-2:720')
  assert.deepEqual(cpu, ['scale=-2:720', 'format=nv12'], 'no GPU scale: the CPU does it, as before')
  assert.equal(uploadsFrames(cpu), false)
  // A software-only filter cannot run after hwupload, so it keeps the CPU chain.
  assert.deepEqual(hwFilters('h264_qsv', true, { w: 1280, h: 720 }, 'scale=-2:720', ['zscale=t=linear']), ['scale=-2:720', 'zscale=t=linear', 'format=nv12'])
})

test('hardware is on by default, and a saved answer still wins', async () => {
  const { resolveHardware } = await import('../src/settings.ts')
  assert.equal(resolveHardware(undefined, true), true, 'nothing saved and the environment allows it: on')
  assert.equal(resolveHardware('on', false), true, 'a saved yes beats TRANSCODE_HARDWARE=false')
  assert.equal(resolveHardware('off', true), false, 'a saved no is respected')
  assert.equal(resolveHardware(undefined, false), false, 'the environment can still turn it off')
})

test('the GPU resize is the same geometry as the scale expression, or none at all', async () => {
  const { scaleTarget } = await import('../src/transcode.ts')
  assert.deepEqual(scaleTarget(1920, 1080, null, 720), { w: 1280, h: 720 }, '1080p to 720p')
  assert.deepEqual(scaleTarget(1920, 800, [1280, 720], 0), { w: 1280, h: 532 }, 'a 2.40:1 film at "720p" is 1280 wide, not 1728 (532, the even side under 533.3)')
  assert.deepEqual(scaleTarget(3840, 2160, [1280, 720], 0), { w: 1280, h: 720 }, '4K fits the box')
  assert.equal(scaleTarget(640, 360, [1280, 720], 0), null, 'a picture already inside the box is never enlarged')
  assert.equal(scaleTarget(undefined, 1080, null, 720), null, 'no width known: the CPU scales rather than guessing an aspect')
})

// ---- subtitles synced to the audio ---------------------------------------------------------------------

/** Speech runs with uneven lengths and gaps, from a fixed seed so the test is the same every time. */
function fakeSpeech(count: number) {
  let seed = 12345
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const runs: { start: number; end: number }[] = []
  let at = 3
  for (let i = 0; i < count; i++) {
    const len = 1 + rnd() * 0.6
    runs.push({ start: at, end: at + len })
    at += len + 0.5 + rnd() * 3.5
  }
  return runs
}

/**
 * The same speech as silencedetect reports it with a music bed playing: the bed is well above the threshold, so the quiet
 * between two lines is not quiet enough and every other run is swallowed by the one before it. Fewer, longer runs -- and
 * most cue starts end up inside a run instead of at its edge, which is what made the old score saturate.
 */
function mergedSpeech(runs: { start: number; end: number }[]) {
  const out: { start: number; end: number }[] = []
  runs.forEach((r, i) => {
    const last = out[out.length - 1]
    if (last && i % 2 === 0) { last.end = r.end; return }
    out.push({ ...r })
  })
  return out
}

test('shiftVtt moves every timing line, clamps at zero, and leaves the rest byte for byte', async () => {
  const { shiftVtt, cueStarts } = await import('../src/subsync.ts')
  const vtt = 'WEBVTT\r\n\r\n1\r\n00:00:01.000 --> 00:00:02.500 align:start\r\nHello --> there\r\n\r\n00:01:00.000 --> 01:00:00.250\r\nBye\r\n'
  assert.equal(shiftVtt(vtt, 0, 1), vtt, 'no shift returns the text itself')
  assert.equal(
    shiftVtt(vtt, 500),
    'WEBVTT\r\n\r\n1\r\n00:00:01.500 --> 00:00:03.000 align:start\r\nHello --> there\r\n\r\n00:01:00.500 --> 01:00:00.750\r\nBye\r\n',
  )
  assert.equal(shiftVtt('WEBVTT\n\n00:00:00.400 --> 00:00:01.000\nHi\n', -1000), 'WEBVTT\n\n00:00:00.000 --> 00:00:00.000\nHi\n', 'never below zero')
  assert.ok(shiftVtt('WEBVTT\n\n01:00.000 --> 02:00.000\nHi\n', 0, 2).includes('00:02:00.000 --> 00:04:00.000'), 'mm:ss timings and a scale')
  assert.deepEqual(cueStarts(vtt), [1000, 60000])
})

test('estimateOffset finds an early subtitle, leaves a right one alone, and is unsure of one that fits nothing', async () => {
  const { estimateOffset, CONFIDENCE_MIN } = await import('../src/subsync.ts')
  const runs = fakeSpeech(90)
  const onTime = runs.map((r) => Math.round((r.start + 0.1) * 1000))
  const right = estimateOffset(onTime, runs)
  assert.equal(right.offsetMs, 0, 'a subtitle that is already on the speech is not moved')
  assert.ok(right.confidence > CONFIDENCE_MIN, `confidence ${right.confidence}`)
  const early = estimateOffset(onTime.map((c) => c - 1500), runs)
  assert.ok(Math.abs(early.offsetMs - 1500) <= 300, `offset ${early.offsetMs}`)
  assert.ok(early.confidence > CONFIDENCE_MIN, `confidence ${early.confidence}`)
  // Lines in the middle of every silence between two runs of speech: no shift within ±6 s can put most of them inside speech.
  const gapMiddles = runs.slice(1).map((r, i) => Math.round(((runs[i].end + r.start) / 2) * 1000))
  const noise = estimateOffset(gapMiddles, runs)
  assert.ok(noise.confidence <= CONFIDENCE_MIN, 'lines nowhere near the speech give no confident answer')
})

test('a line laid late is pulled back, and one laid early is pushed forward', async () => {
  const { estimateOffset, CONFIDENCE_MIN } = await import('../src/subsync.ts')
  // The mask a music bed leaves behind: silencedetect hears the bed as well as the voice, so runs merge across the gaps
  // between two lines and most cue starts sit in the middle of a run rather than at its edge. This is what the box measured.
  const runs = mergedSpeech(fakeSpeech(120))
  const onMarks = runs.map((r) => Math.round((r.start + 0.08) * 1000)) // a line goes up a frame or two before the word

  const right = estimateOffset(onMarks, runs)
  assert.equal(right.offsetMs, 0, 'already on its marks: not moved')
  assert.ok(right.confidence > CONFIDENCE_MIN, `confidence ${right.confidence}`)

  // Five hundred milliseconds out used to come back as "no shift needed" with 0.93 confidence, because every shift that
  // left the line anywhere inside its run scored the same. The answer has to move now, and in the right direction.
  for (const late of [400, 500, 900, 1500]) {
    const e = estimateOffset(onMarks.map((c) => c + late), runs)
    assert.ok(Math.abs(e.offsetMs + late) <= 250, `a line ${late} ms late comes back as ${e.offsetMs} ms`)
    assert.ok(e.confidence > CONFIDENCE_MIN, `confidence ${e.confidence} for ${late} ms late`)
  }
  // An early subtitle used to be pushed further early: the plateau rule took its edge nearest zero, and for a subtitle on
  // the far side of zero that edge is on the wrong side of it.
  for (const early of [600, 1200]) {
    const e = estimateOffset(onMarks.map((c) => c - early), runs)
    assert.ok(Math.abs(e.offsetMs - early) <= 250, `a line ${early} ms early comes back as ${e.offsetMs} ms`)
    assert.ok(e.confidence > CONFIDENCE_MIN, `confidence ${e.confidence} for ${early} ms early`)
  }
  // And lines that belong to the same paragraph, deep inside one long merged run, carry no information about where a line
  // should start -- there is no assertion here that they must not move: a set of cues spaced like the runs themselves does
  // align to the starts of those runs, and refusing it would be refusing a real (if meaningless) coincidence.
})

test('a fit nowhere near the speech is still refused, on a mask a music bed has merged', async () => {
  const { estimateOffset, CONFIDENCE_MIN } = await import('../src/subsync.ts')
  const runs = mergedSpeech(fakeSpeech(120))
  const last = runs[runs.length - 1].end
  // Evenly spaced lines, with no relation to where anybody speaks: whatever shift is tried, they land in the same places.
  const nowhere = Array.from({ length: 90 }, (_, i) => Math.round(((i + 0.5) * last * 1000) / 90))
  const e = estimateOffset(nowhere, runs)
  assert.ok(e.confidence <= CONFIDENCE_MIN, `confidence ${e.confidence} for lines with no relation to the speech`)
})

test('fitSync reads a frame-rate mismatch as drift and fits t*scale+offset', async () => {
  const { fitSync } = await import('../src/subsync.ts')
  const runs = fakeSpeech(240)
  const real = runs.map((r) => Math.round((r.start + 0.1) * 1000))
  const duration = runs[runs.length - 1].end + 5
  const drifted = real.map((c) => Math.round(c / 1.01)) // the subtitle runs 1% fast, so it ends up far too early
  const fit = fitSync(drifted, runs, duration)
  assert.ok(Math.abs(fit.scale - 1.01) < 0.004, `scale ${fit.scale}`)
  const worst = Math.max(...drifted.map((c, i) => Math.abs(c * fit.scale + fit.offsetMs - real[i])))
  assert.ok(worst < 700, `worst line off by ${worst} ms`)
})

/*
  Every fit this gate was decided on: measured on the box's own silencedetect masks against the subtitle each episode actually
  has (/tmp/syn/harness/measure.ts; Always Sunny S18E01 and S18E04, Curb S12E02, South Park S29E03, Shaun Tan S01E01-E06).
  `peak` is the top of the score curve, `rival` the score 600 ms either side of the answer, `offset_ms` what the fitter answered,
  `sure` whether the curve is one worth believing at all, `applies` whether it also moves anything.
*/
const REAL_FITS: { name: string; cues: number; offset_ms: number; peak: number; rival: number; sure: boolean; applies: boolean }[] = [
  { name: 'Always Sunny S18E01', cues: 509, offset_ms: 150, peak: 0.242, rival: 0.077, sure: true, applies: true },
  { name: 'Curb S12E02, the srt beside the file', cues: 557, offset_ms: 0, peak: 0.415, rival: 0.09, sure: true, applies: false },
  { name: 'Curb S12E02, the other track', cues: 863, offset_ms: 450, peak: 0.366, rival: 0.07, sure: true, applies: true },
  { name: 'South Park S29E03', cues: 559, offset_ms: 200, peak: 0.218, rival: 0.047, sure: true, applies: true },
  { name: 'Shaun Tan S01E01', cues: 286, offset_ms: 0, peak: 0.315, rival: 0.115, sure: true, applies: false },
  { name: 'Shaun Tan S01E02', cues: 332, offset_ms: 150, peak: 0.274, rival: 0.093, sure: true, applies: true },
  { name: 'Shaun Tan S01E03', cues: 324, offset_ms: 250, peak: 0.343, rival: 0.096, sure: true, applies: true },
  { name: 'Shaun Tan S01E04', cues: 260, offset_ms: 250, peak: 0.288, rival: 0.108, sure: true, applies: true },
  { name: 'Shaun Tan S01E05', cues: 367, offset_ms: 200, peak: 0.275, rival: 0.074, sure: true, applies: true },
  { name: 'Shaun Tan S01E06', cues: 322, offset_ms: 200, peak: 0.286, rival: 0.09, sure: true, applies: true },
  // The two Always Sunny S18E04 tracks. silencedetect found 111 runs of speech in a twenty-minute episode, so a few hundred
  // lines land near one of them by chance: sharp against its own rival, four times it, and worth nothing.
  { name: 'Always Sunny S18E04, first track', cues: 498, offset_ms: 0, peak: 0.09, rival: 0.022, sure: false, applies: false },
  { name: 'Always Sunny S18E04, second track', cues: 509, offset_ms: 0, peak: 0.096, rival: 0.022, sure: false, applies: false },
]

const LONG_AGO = 400 * 24 * 3600 * 1000

/*
  Requirement the whole change turns on: the nine episodes that are actually masked get corrected, the ones that are not are
  left alone, and a row that is sure is never re-measured just for being old -- while a row that is not sure is, because the
  answer it holds is not one.
*/
test('the gate passes every real fit that is properly masked, and refuses the two that are not', async () => {
  const { syncApplies, needsMeasure, FIT_VERSION } = await import('../src/subsync.ts')
  for (const f of REAL_FITS) {
    const row = { offset_ms: f.offset_ms, scale: 1, confidence: 0, cues: f.cues, peak: f.peak, rival: f.rival, fit_version: FIT_VERSION, measured_at: 0 }
    assert.equal(syncApplies(row), f.applies, `${f.name}: applies on peak ${f.peak} rival ${f.rival}`)
    assert.equal(needsMeasure(row, LONG_AGO), !f.sure, `${f.name}: re-measured only when the curve is not one worth believing`)
  }
})

test('a bad mask is refused for being worthless, not for being flat -- and a flat curve is refused too', async () => {
  const { syncApplies, PEAK_MIN, PEAK_OVER_FAR } = await import('../src/subsync.ts')
  // Always Sunny S18E04 in the shape the decision named it: a sharp peak (.028 over .007 is four times its rival) that is still
  // nothing, because the mask it was measured against is not speech.
  assert.equal(syncApplies({ offset_ms: 500, scale: 1, confidence: 0.9, cues: 498, peak: 0.028, rival: 0.007 }), false, 'sharp and worthless')
  // The other way to be wrong: a music bed or a long quiet stretch scores every shift well, so the winner is luck.
  assert.equal(syncApplies({ offset_ms: 500, scale: 1, confidence: 0.9, cues: 500, peak: 0.3, rival: 0.15 }), false, 'high and flat')
  assert.equal(syncApplies({ offset_ms: 500, scale: 1, confidence: 0.9, cues: 500, peak: PEAK_MIN, rival: PEAK_MIN / PEAK_OVER_FAR }), true, 'the floor itself is allowed')
  assert.equal(syncApplies({ offset_ms: 500, scale: 1, confidence: 0.9, cues: 500, peak: 0.199, rival: 0 }), false, 'a hair under the floor is not')
  assert.equal(syncApplies({ offset_ms: 500, scale: 1, confidence: 0.9, cues: 500, peak: 0.3, rival: 0.13 }), false, 'and neither is a peak under 2.5x its rival')
})

test('syncApplies: a shift needs enough lines, a peak, and something to do', async () => {
  const { syncApplies, appliedOffset } = await import('../src/subsync.ts')
  assert.equal(syncApplies({ offset_ms: 800, scale: 1, confidence: 0, cues: 300, peak: 0.45, rival: 0.05 }), true)
  assert.equal(syncApplies({ offset_ms: 800, scale: 1, confidence: 0, cues: 11, peak: 0.9, rival: 0 }), false, 'too few lines')
  assert.equal(syncApplies({ offset_ms: 0, scale: 1, confidence: 0, cues: 300, peak: 0.9, rival: 0 }), false, 'nothing to move')
  assert.equal(syncApplies({ offset_ms: 0, scale: 1.01, confidence: 0, cues: 300, peak: 0.9, rival: 0 }), true, 'drift on its own moves every line')
  assert.equal(syncApplies({ offset_ms: 100, scale: 1, confidence: 0, cues: 300, peak: 0.9, rival: 0 }), false, '100 ms is under the quarter second the statistic resolves, so it is no correction')
  assert.equal(syncApplies({ offset_ms: 800, scale: 1, confidence: 0, cues: 300 }), false, 'a row with no peak stored (written before FIT_VERSION 3) is not believed')
  assert.equal(syncApplies(undefined), false)
  assert.equal(appliedOffset(-400), -500)
  assert.equal(appliedOffset(400), 500)
  assert.equal(appliedOffset(-375), -500, 'ties go away from zero, both ways round')
  assert.equal(appliedOffset(375), 500)
  assert.equal(appliedOffset(-2000), -2000)
  assert.equal(appliedOffset(0), 0)
})

test('a well-masked episode 400 ms out is corrected, by the quarter second the statistic can resolve', async () => {
  const { fitSync, saveSync, syncRow, shiftFor, syncApplies, APPLY_STEP } = await import('../src/subsync.ts')
  const runs = fakeSpeech(120)
  const onMarks = runs.map((r) => Math.round((r.start + 0.08) * 1000))
  const duration = runs[runs.length - 1].end + 5
  // A line is scored against a 250 ms window around a speech start, so the curve has a 250 ms plateau and the answer lands
  // somewhere inside it -- which is exactly why the offset is served a quarter second at a time.
  const fit = fitSync(onMarks.map((c) => c + 400), runs, duration)
  assert.ok(Math.abs(fit.offsetMs + 400) <= 250, `a line 400 ms late comes back as ${fit.offsetMs} ms`)
  assert.ok(fit.peak >= 0.9, `peak ${fit.peak}: every line is on a speech start`)
  assert.ok(fit.peak >= 2.5 * fit.rival, `peak ${fit.peak} against a rival of ${fit.rival}`)
  saveSync(31, 0, 'embedded:3', fit)
  assert.equal(syncApplies(syncRow(31, 0, 'embedded:3')), true, 'stored and believed')
  const shift = shiftFor(31, 0, 'embedded:3')
  assert.equal(shift.measured, true, 'the measurement is what is served')
  assert.equal(Math.abs(shift.offsetMs % APPLY_STEP), 0, `served ${shift.offsetMs} ms: a quarter second at a time`)
  assert.ok(Math.abs(shift.offsetMs + 400) <= 125, `served ${shift.offsetMs} ms for a line 400 ms out`)
  assert.ok(Math.abs(shift.offsetMs + 400) < 400, 'and nearer the truth than doing nothing')
})

test('a good-mask episode already right stays at zero and is treated as sure, however old', async () => {
  const { fitSync, saveSync, syncRow, shiftFor, needsMeasure, syncApplies, FIT_VERSION } = await import('../src/subsync.ts')
  const runs = fakeSpeech(120)
  const onMarks = runs.map((r) => Math.round((r.start + 0.08) * 1000))
  const fit = fitSync(onMarks, runs, runs[runs.length - 1].end + 5)
  assert.equal(fit.offsetMs, 0, 'a subtitle already on the speech is not moved')
  assert.equal(fit.scale, 1)
  saveSync(32, 0, 'file:episode.srt', fit)
  const stored = syncRow(32, 0, 'file:episode.srt')!
  assert.equal(stored.fit_version, FIT_VERSION)
  const row = { ...stored, measured_at: 0 }
  assert.equal(needsMeasure(row, LONG_AGO), false, 'sure and finding nothing to do: not re-decoded for being old')
  assert.equal(needsMeasure({ ...row, peak: 0.09, rival: 0.022 }, LONG_AGO), true, 'not sure and old: worth another look')
  assert.equal(needsMeasure({ ...row, peak: 0.09, rival: 0.022 }, 0), false, 'not sure but only just measured: not yet')
  assert.deepEqual(shiftFor(32, 0, 'file:episode.srt'), { offsetMs: 0, scale: 1, manual: 0, measured: false }, 'nothing to move is served as nothing')
  assert.equal(syncApplies(row), false, 'and it applies nothing, because there is nothing to apply')
})

/* The nudge a person gives the subtitles by eye, and the measurement it sits on top of. Both are rows in the same in-memory
   database the rest of these tests use, so this is the real store rather than a stand-in. */
test('a nudge beats the measurement, and reset gives the measurement back', async () => {
  const { saveSync, setManualOffset, shiftFor, shiftVtt, FIT_VERSION } = await import('../src/subsync.ts')
  const key = 'embedded:2'
  saveSync(11, 0, key, { offsetMs: 2000, scale: 1, confidence: 0.9, cues: 300, peak: 0.415, rival: 0.09 })
  assert.deepEqual(shiftFor(11, 0, key), { offsetMs: 2000, scale: 1, manual: 0, measured: true }, 'nothing nudged: the measurement')
  assert.equal(shiftVtt('WEBVTT\n\n00:00:10.000 --> 00:00:11.000\nHi\n', shiftFor(11, 0, key).offsetMs), 'WEBVTT\n\n00:00:12.000 --> 00:00:13.000\nHi\n')

  setManualOffset(11, 0, key, 750)
  assert.deepEqual(shiftFor(11, 0, key), { offsetMs: 750, scale: 1, manual: 750, measured: true }, 'the person wins')
  // 0.25 s a press has to mean 0.25 s, so the measurement's own offset is not added on top of the nudge. Its drift is kept:
  // that is a property of the cut, it moves every line by the same amount at any one moment, and no button can show it.
  saveSync(13, 0, key, { offsetMs: 2000, scale: 1.01, confidence: 0.9, cues: 300, peak: 0.415, rival: 0.09 })
  setManualOffset(13, 0, key, 250)
  assert.deepEqual(shiftFor(13, 0, key), { offsetMs: 250, scale: 1.01, manual: 250, measured: true }, 'the nudge with the drift')

  setManualOffset(11, 0, key, 0)
  assert.deepEqual(shiftFor(11, 0, key), { offsetMs: 2000, scale: 1, manual: 0, measured: true }, 'reset: back to the measurement')
  assert.equal(FIT_VERSION >= 1, true)
})

test('measuring a subtitle again keeps the nudge', async () => {
  const { saveSync, setManualOffset, shiftFor, needsMeasure, FIT_VERSION } = await import('../src/subsync.ts')
  const key = 'online:eng'
  saveSync(12, 1, key, { offsetMs: -1500, scale: 1, confidence: 0.8, cues: 240, peak: 0.3, rival: 0.08 })
  setManualOffset(12, 1, key, -500)
  assert.equal(shiftFor(12, 1, key).offsetMs, -500)
  // The fitter moves on, so the old answer is worth taking again -- and taking it must not lose what the person set.
  saveSync(12, 1, key, { offsetMs: -1250, scale: 1, confidence: 0.95, cues: 244, peak: 0.35, rival: 0.08 })
  assert.equal(shiftFor(12, 1, key).offsetMs, -500, 'the nudge is still the number being served')
  assert.equal(shiftFor(12, 1, key).manual, -500)
  assert.equal(needsMeasure(undefined), true, 'nothing stored: measure it')
  assert.equal(needsMeasure({ offset_ms: 0, scale: 1, confidence: 0.9, cues: 300, peak: 0.415, rival: 0.09, fit_version: FIT_VERSION, measured_at: 0 }), false, 'current and sure: leave it alone')
  assert.equal(needsMeasure({ offset_ms: 900, scale: 1, confidence: 0.9, cues: 300, peak: 0.415, rival: 0.09, fit_version: FIT_VERSION - 1, measured_at: Math.floor(Date.now() / 1000) }), true, 'an older fitter made it: measure again')
  assert.equal(needsMeasure({ offset_ms: 900, scale: 1, confidence: 0.1, cues: 300, peak: 0.09, rival: 0.022, fit_version: FIT_VERSION, measured_at: Math.floor(Date.now() / 1000) }), false, 'never sure, but only just measured: not yet')
  assert.equal(needsMeasure({ offset_ms: 900, scale: 1, confidence: 0.1, cues: 300, peak: 0.09, rival: 0.022, fit_version: FIT_VERSION, measured_at: Math.floor(Date.now() / 1000) - 8 * 24 * 3600 }), true, 'never sure and a week old: worth another look')
})

test('the nudge endpoint takes a number it can trust and nothing else', async () => {
  const { offsetAsk, OFFSET_MAX } = await import('../src/subsync.ts')
  const good = { torrentId: 7, fileIndex: 0, key: 'embedded:1', offsetMs: -750 }
  assert.deepEqual(offsetAsk(good), { t: 7, f: 0, key: 'embedded:1', offsetMs: -750 })
  assert.deepEqual(offsetAsk({ ...good, offsetMs: OFFSET_MAX }), { t: 7, f: 0, key: 'embedded:1', offsetMs: OFFSET_MAX }, 'the edge itself is allowed')
  assert.equal(typeof offsetAsk({ ...good, offsetMs: OFFSET_MAX + 250 }), 'string', 'past half a minute is not a late subtitle')
  assert.equal(typeof offsetAsk({ ...good, offsetMs: -OFFSET_MAX - 1 }), 'string')
  assert.equal(typeof offsetAsk({ ...good, offsetMs: '750' }), 'string', 'a number means a number')
  assert.equal(typeof offsetAsk({ ...good, offsetMs: Number.NaN }), 'string')
  assert.equal(typeof offsetAsk({ ...good, offsetMs: 250.5 }), 'string', 'quarter seconds, not fractions of one')
  assert.equal(typeof offsetAsk({ ...good, offsetMs: undefined }), 'string')
  assert.equal(typeof offsetAsk({ ...good, offsetMs: Infinity }), 'string')
  assert.equal(typeof offsetAsk({ ...good, key: 'somewhere else' }), 'string', 'not a subtitle the server files')
  assert.equal(typeof offsetAsk({ ...good, key: '' }), 'string')
  assert.equal(typeof offsetAsk({ ...good, torrentId: 'seven' }), 'string')
  assert.equal(typeof offsetAsk({ ...good, fileIndex: -1 }), 'string')
  assert.equal(typeof offsetAsk(null), 'string')
})

test('speechFrom is the complement of the silences, clipped to the file', async () => {
  const { speechFrom } = await import('../src/subsync.ts')
  assert.deepEqual(speechFrom([{ start: 0, end: 2 }, { start: 5, end: 7 }, { start: 98, end: 120 }], 100), [{ start: 2, end: 5 }, { start: 7, end: 98 }])
  assert.deepEqual(speechFrom([], 60), [{ start: 0, end: 60 }])
})

// ---- downloads slow down while something plays -----------------------------------------------------------

/** A qBittorrent that only knows its download limit: reads of the preferences and writes of dl_limit, every call counted. */
function fakeEngine(limit: number) {
  const st = { limit, calls: 0, sets: [] as number[] }
  globalThis.fetch = (async (u: any, init: any) => {
    st.calls++
    const url = String(u)
    if (url.endsWith('/api/v2/app/preferences')) return new Response(JSON.stringify({ dl_limit: st.limit }))
    if (url.endsWith('/api/v2/app/setPreferences')) {
      st.limit = JSON.parse(init.body.get('json')).dl_limit
      st.sets.push(st.limit)
      return new Response('')
    }
    return new Response('', { status: 404 })
  }) as any
  return st
}
const paceRows = async () => (await import('../src/db.ts')).db.prepare(`SELECT COUNT(*) AS n FROM settings WHERE key IN ('pace_saved_limit','pace_capped')`).get() as { n: number }

test('pace: watching caps the downloads, idling restores the original limit exactly once', async () => {
  const { setWatching, tick } = await import('../src/pace.ts')
  const realFetch = globalThis.fetch
  config.pace.enabled = true
  config.pace.capKbps = 2500
  const cap = 2500 * 1024
  const eng = fakeEngine(1_000_000)
  try {
    await setWatching(true, '1:0')
    assert.equal(eng.limit, cap)
    await tick(Date.now() + 30_000)
    assert.equal(eng.limit, cap, 'half a minute of quiet is not yet idle')
    await tick(Date.now() + 61_000)
    assert.equal(eng.limit, 1_000_000, 'the person\'s own limit is back')
    await setWatching(false)
    await tick(Date.now() + 120_000)
    assert.deepEqual(eng.sets, [cap, 1_000_000], 'restored once, not again')
    assert.equal((await paceRows()).n, 0)
  } finally { globalThis.fetch = realFetch }
})

test('pace: a second setWatching(true) is a no-op, and an old cap never replaces the saved original', async () => {
  const { setWatching } = await import('../src/pace.ts')
  const { db } = await import('../src/db.ts')
  const realFetch = globalThis.fetch
  config.pace.enabled = true
  config.pace.capKbps = 2500
  const cap = 2500 * 1024
  // A cap left on by an earlier run: the engine reports OUR cap, and 500000 is what the person had.
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('pace_saved_limit', '500000'), ('pace_capped', '1')`).run()
  const eng = fakeEngine(cap)
  try {
    await setWatching(true)
    const calls = eng.calls
    await setWatching(true)
    await setWatching(true, 'again')
    assert.equal(eng.calls, calls, 'no engine calls for a repeat')
    await setWatching(false)
    assert.equal(eng.limit, 500000, 'the original, not the cap')
  } finally { globalThis.fetch = realFetch }
})

test('pace: on start, a cap left behind by a crash is taken off before anything else', async () => {
  const { recoverPace } = await import('../src/pace.ts')
  const { db } = await import('../src/db.ts')
  const realFetch = globalThis.fetch
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('pace_saved_limit', '750000'), ('pace_capped', '1')`).run()
  const eng = fakeEngine(2500 * 1024)
  try {
    await recoverPace()
    assert.equal(eng.limit, 750000)
    await recoverPace()
    assert.deepEqual(eng.sets, [750000], 'nothing left to restore the second time')
    assert.equal((await paceRows()).n, 0)
  } finally { globalThis.fetch = realFetch }
})

test('the newest-upload-per-show order comes from an index, not a table lookup per release', async () => {
  const { db } = await import('../src/db.ts')
  // 0.3.129: this statement scanned releases_series and fetched the `time` column from the table for every one of 195k
  // rows, so it read ~490 MB. The network crawler asks for it every two seconds, which was 10% of a core on an idle box.
  const plan = (db.prepare('EXPLAIN QUERY PLAN SELECT series_id, MAX(time) AS t FROM releases GROUP BY series_id').all() as { detail: string }[])
    .map((p) => p.detail).join('; ')
  assert.match(plan, /COVERING INDEX releases_series_time/, `without the covering index each run reads the whole table: ${plan}`)
})

test('that order is remade only when the catalogue moves, not on every two-second tick', async () => {
  const { db, now } = await import('../src/db.ts')
  const { latestBySeries } = await import('../src/networks.ts')
  const { releasesChanged } = await import('../src/seasons.ts')
  const add = (id: number, seriesId: number, time: number) => db.prepare(
    "INSERT OR REPLACE INTO releases (torrent_id, series_id, series, group_name, time, info_hash, fetched_at) VALUES (?,?,'S','G',?,'h',?)")
    .run(id, seriesId, time, now())
  add(90001, 501, 100)
  releasesChanged()
  assert.equal(latestBySeries().get(501), 100, 'a row stored and announced is seen at once')
  add(90002, 501, 500) // stored without announcing it: the answer must still be the one already built
  assert.equal(latestBySeries().get(501), 100, 'nothing is re-read while the catalogue is unchanged')
  releasesChanged()
  assert.equal(latestBySeries().get(501), 500)
})

test('a trailer found by search or pasted on BTN is kept only when its title is this show\'s trailer', async () => {
  const { trailerTitleFits: fits, bareName } = await import('../src/details.ts')
  assert.equal(bareName('Doctor Who (2005)'), 'Doctor Who')
  assert.equal(bareName('The Office (US)'), 'The Office')
  assert.ok(fits('Severance — Official Trailer | Apple TV+', 'Severance', 2022))
  assert.ok(fits('Succession Season 4 | Official Trailer | HBO', 'Succession', 2018))
  assert.ok(fits('DARK | Official Trailer | Netflix', 'Dark', 2017))
  assert.ok(fits('Shōgun | Official Trailer | FX', 'Shogun (2024)', 2024))
  assert.ok(!fits('Dark Matter — Official Trailer | Apple TV+', 'Dark', 2017), 'another show whose name starts the same')
  assert.ok(!fits('Office Space - Trailer', 'The Office (US)', 2005))
  assert.ok(!fits('Doctor Who Season 1 Trailer (1963)', 'Doctor Who (2005)', 2005), 'an older show of the same name')
  assert.ok(!fits('Industry Season 3 Trailer Reaction', 'Industry', 2020), 'a reaction, not the trailer')
  assert.ok(!fits('Industry Season 3 | Episode 1 Clip', 'Industry', 2020), 'not a trailer at all')
})

test('a film of the same name is not taken for the series', async () => {
  const { trailerTitleFits: fits } = await import('../src/details.ts')
  const f = { year: 2000, network: 'CBS', country: 'US', movieNamed: true }
  assert.ok(!fits('Survivor (2015) Official Trailer', 'Survivor', f), 'a bare title is the film')
  assert.ok(!fits('Survivor - Official Movie Trailer', 'Survivor', f))
  assert.ok(fits('Survivor Season 47 Official Trailer | CBS', 'Survivor', f))
  assert.ok(!fits('Survivor In Theaters Trailer', 'Survivor', { year: 2000 }), 'film words always rule it out')
})

test('when two shows share a name, a trailer has to say which one it is', async () => {
  const { trailerTitleFits: fits } = await import('../src/details.ts')
  const bbc = { year: 2019, ended: 2023, country: 'GB', network: 'BBC One', ambiguous: true }
  const cbs = { year: 2021, ended: null, country: 'US', network: 'CBS', ambiguous: true }
  assert.ok(fits('Ghosts | Trailer - BBC', 'Ghosts (UK)', bbc), 'names its network')
  assert.ok(fits('Ghosts Series 2 Trailer 2020', 'Ghosts (UK)', bbc), 'names a year it ran')
  assert.ok(!fits('Ghosts | Official Trailer | CBS', 'Ghosts (UK)', bbc), 'names the other show\'s network')
  assert.ok(!fits('Ghosts (US) Official Trailer', 'Ghosts (UK)', bbc), 'names the other show\'s country')
  assert.ok(!fits('Ghosts Official Trailer', 'Ghosts (UK)', bbc), 'says nothing of which Ghosts it is')
  assert.ok(fits('Ghosts: Join Us Season 3 Trailer | CBS', 'Ghosts (US)', cbs), '"Us" in a subtitle is not a country')
  assert.ok(!fits('Ghosts | Trailer - BBC', 'Ghosts (US)', cbs))
  assert.ok(fits('Sky Rojo | Official Trailer | Netflix', 'Sky Rojo', { year: 2021, network: 'Netflix', ambiguous: true }), 'its own name does not name Sky')
  assert.ok(fits('Severance — Official Trailer | Apple TV+', 'Severance', { year: 2022, country: 'US', network: 'Apple TV+' }), 'a name only one show has needs no more')
})

test('prefs: caption size is kept per person and per kind of screen; anything else is refused', async () => {
  const { createUser, setPrefs, login, userFor } = await import('../src/auth.ts')
  const a = createUser('prefa', 'password123', false), b = createUser('prefb', 'password123', false)
  setPrefs(a.id, { 'cueSize.tv': 'l' })
  assert.deepEqual(setPrefs(a.id, { 'cueSize.phone': 's' }).prefs, { 'cueSize.tv': 'l', 'cueSize.phone': 's' })
  for (const bad of [{ 'cueSize.tv': 'huge' }, { 'evil.tv': 'l' }, { 'cueSize.fridge': 'm' }, { 'cueSize.tv.x': 'm' }]) assert.throws(() => setPrefs(a.id, bad), /Not a setting/)
  const r = await login('prefa', 'password123')
  assert.ok('token' in r)
  assert.deepEqual(userFor({ headers: { cookie: `flix_session=${r.token}` } } as any)!.prefs, { 'cueSize.tv': 'l', 'cueSize.phone': 's' }, 'a refused change leaves the rest')
  assert.deepEqual(setPrefs(b.id, {}).prefs, {}, 'another person has their own')
})

test('a play that turns an engine-held torrent back on counts the bytes it will fetch, so a full disk is refused up front', async () => {
  const { addedBytes } = await import('../src/streaming.ts')
  const GB = 1024 ** 3
  const f = (index: number, size: number, progress: number, priority: number) => ({ index, name: `e${index}.mkv`, size, progress, priority, piece_range: [0, 0] as [number, number] })
  // A season pack: E01 done, E02 half there and still wanted, E03 skipped, E04 skipped (trimmed or never chosen).
  const files = [f(0, GB, 1, 1), f(1, 2 * GB, 0.5, 1), f(2, GB, 0, 0), f(3, GB, 0, 0)]
  assert.equal(addedBytes(files, new Set([0, 1, 2]), false), GB, 'turning E03 on adds its gigabyte; a running E02 is already counted by the engine')
  assert.equal(addedBytes(files, new Set([0, 1, 2]), true), 2 * GB, 'a stopped torrent resuming adds what E02 still has to fetch')
  assert.equal(addedBytes(files, new Set([0]), false), 0, 'playing a finished episode fetches nothing')
})

test('trailers and clips: only English ones, and clips must be the cast or makers on this show', async () => {
  const { looksEnglish, clipTitleFits } = await import('../src/details.ts')
  assert.equal(looksEnglish('Severance — Official Trailer | Apple TV+'), true)
  assert.equal(looksEnglish('Jujutsu Kaisen Season 2 | OFFICIAL TRAILER | English Dub'), true)
  assert.equal(looksEnglish('呪術廻戦 第2期 PV'), false)
  assert.equal(looksEnglish('Jujutsu Kaisen Season 2 PV2'), false)
  assert.equal(looksEnglish('Jujutsu Kaisen Season 2 Trailer [English Sub]'), false) // still Japanese
  assert.equal(looksEnglish('Severance | Tráiler oficial | Apple TV+'), false)
  assert.equal(looksEnglish('Severance - Bande annonce VOSTFR'), false)
  assert.equal(looksEnglish('Severance Trailer (Deutsch)'), false)
  assert.equal(looksEnglish('Сериал Разделение трейлер'), false)
  assert.equal(looksEnglish(null), true) // nothing to go on
  assert.equal(clipTitleFits('Severance: Adam Scott and Britt Lower Cast Interview', 'Severance', { year: 2022 }), true)
  assert.equal(clipTitleFits('Severance — Inside the Episode | Apple TV+', 'Severance', { year: 2022 }), true)
  assert.equal(clipTitleFits('Severance Behind the Scenes Featurette', 'Severance', { year: 2022 }), true)
  assert.equal(clipTitleFits('Severance Season 2 Reaction and Review', 'Severance', { year: 2022 }), false) // someone else's opinion
  assert.equal(clipTitleFits('Severance Ending Explained', 'Severance', { year: 2022 }), false)
  assert.equal(clipTitleFits('Severance Official Trailer', 'Severance', { year: 2022 }), false) // a trailer, not a clip
  assert.equal(clipTitleFits('Dark Matter Cast Interview', 'Dark', { year: 2017 }), false) // another show
  assert.equal(clipTitleFits('Severance Cast Interview (Entrevista en español)', 'Severance', { year: 2022 }), false)
})
