// Conversions and their background work, through the real ffmpeg: two screens on one converted episode, copied pieces cut
// where the playlist says from an MKV and an MP4 alike, a pack trim that leaves the episode on screen alone, a remux whose
// input gives up, a subtitle read at the download edge, and the timers and priorities of jobs that come and go.
// Needs ffmpeg; skipped without it.
import { test, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createReadStream, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let hasFfmpeg = true
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }) } catch { hasFfmpeg = false }
const skip = !hasFfmpeg

const dir = mkdtempSync(join(tmpdir(), 'flix-conv-'))
const ff = (args: string[]) => execFileSync('ffmpeg', ['-v', 'error', ...args, '-y'])
// A picture that has to be converted (MPEG-4 Part 2 with AC-3), for the encoder.
const encSrc = join(dir, 'enc.mkv')
// H.264 with B-frames, as a normal WEB-DL has, keyframes every 2 s plus scene cuts: the copied picture.
const mkvSrc = join(dir, 'bf.mkv')
const mp4Src = join(dir, 'bf.mp4')
// A subtitle every 3 s, for the read at the download edge.
const subSrc = join(dir, 'subbed.mkv')
// Five minutes with a keyframe every 6 s, for a remux of a download that arrives slowly (I16).
const longSrc = join(dir, 'long.mkv')
// HDR10: HEVC Main 10, BT.2020, PQ, with its mastering metadata, for the tone-map (I3).
const hdrSrc = join(dir, 'hdr.mkv')
if (hasFfmpeg) {
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=60:size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=duration=60', '-c:v', 'mpeg4', '-c:a', 'ac3', encSrc])
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=120:size=320x180:rate=24', '-f', 'lavfi', '-i', 'sine=duration=120', '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '3',
    '-pix_fmt', 'yuv420p', '-g', '48', '-force_key_frames', '13,13.5,30.2,61,61.3', '-c:a', 'ac3', mkvSrc])
  ff(['-i', mkvSrc, '-c:v', 'copy', '-c:a', 'aac', mp4Src])
  const cues = Array.from({ length: 100 }, (_, i) => { const t = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')},000`; return `${i + 1}\n${t(i * 3)} --> ${t(i * 3 + 2)}\nLine ${i}\n` }).join('\n')
  writeFileSync(join(dir, 'subs.srt'), cues)
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=300:size=160x90:rate=10', '-i', join(dir, 'subs.srt'), '-c:v', 'libx264', '-preset', 'ultrafast', '-c:s', 'srt', subSrc])
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=300:size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=duration=300', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '150',
    '-pix_fmt', 'yuv420p', '-c:a', 'ac3', longSrc])
  ff(['-f', 'lavfi', '-i', 'testsrc2=duration=8:size=320x180:rate=24', '-f', 'lavfi', '-i', 'sine=duration=8', '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le',
    '-x265-params', 'log-level=error:hdr10=1:repeat-headers=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400',
    '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-c:a', 'ac3', hdrSrc])
}

/** Which file each torrent id stands for, and how its download behaves. */
const files: Record<number, string> = { 51: encSrc, 52: mkvSrc, 53: mp4Src, 54: mkvSrc, 55: mkvSrc, 56: mkvSrc, 57: subSrc, 58: mkvSrc, 59: mkvSrc, 60: hdrSrc, 61: longSrc }
const hung: import('node:http').ServerResponse[] = []
// Stands in for Flix's own /raw endpoint. 56 is a download whose reader gives up part way; 57 one that has arrived up to
// half, plus its last pieces (qBittorrent fetches the ends of a file first), and waits at the edge.
const raw = createServer((req, res) => {
  const t = Number(/\/stream\/(\d+)\//.exec(req.url ?? '')?.[1])
  const file = files[t]
  const size = statSync(file).size
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '')
  const start = m ? Number(m[1] || 0) : 0, end = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1
  res.writeHead(m ? 206 : 200, { 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'content-type': 'video/x-matroska', ...(m ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) })
  if (t === 56) { const cut = Math.floor(size * 0.4); if (start >= cut) return res.destroy(); createReadStream(file, { start, end: cut }).on('end', () => res.destroy()).pipe(res, { end: false }); return }
  if (t === 57) {
    const edge = Math.floor(size / 2), tail = Math.floor(size * 0.95)
    if (start >= tail) return void createReadStream(file, { start, end }).pipe(res)
    hung.push(res)
    if (start >= edge) return
    createReadStream(file, { start, end: edge - 1 }).pipe(res, { end: false })
    return
  }
  if (t === 61) {
    // A download arriving at about 400 KB/s: the five minutes take some 20 s to come through.
    const rs = createReadStream(file, { start, end, highWaterMark: 16384 })
    rs.on('data', (c) => { rs.pause(); res.write(c); setTimeout(() => rs.resume(), 40) })
    rs.on('end', () => res.end())
    res.on('close', () => rs.destroy())
    return
  }
  createReadStream(file, { start, end }).pipe(res)
})
await new Promise<void>((ok) => raw.listen(0, '127.0.0.1', ok))
process.env.PORT = String((raw.address() as any).port)
process.env.DB_PATH = ':memory:'
process.env.DATA_DIR = dir
const tc = await import('../src/transcode.ts')
const { config } = await import('../src/config.ts')
config.transcode.mode = 'auto'
config.transcode.maxJobs = 4

after(() => { for (const id of Object.keys(files)) tc.stopJobsFor(Number(id)); for (const r of hung) r.destroy(); raw.closeAllConnections(); raw.close() })

const firstPts = (f: string) => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', f]).toString().trim().split(/\s+/).map((x) => parseFloat(x)).filter(Number.isFinite).sort((a, b) => a - b)[0])
const name = (n: number) => `seg${String(n).padStart(5, '0')}.ts`
const startsOf = (list: string) => { const lens = [...list.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1])); return lens.map((_, i) => lens.slice(0, i).reduce((a, b) => a + b, 0)) }
const whole = (id: number, src: string) => ({ complete: true, source: src, savePath: dir })

test('two screens on the same converted episode at different places both get their pieces (B8)', { skip }, async () => {
  const p = await tc.probe(51, 0)
  await tc.ensureHls(51, 0, p)
  const ac = new AbortController()
  // One screen starts at the beginning, the other resumes further on, both asking at once, piece after piece. Before the
  // fix each 60 ms poll killed the other's ffmpeg and restarted its own: neither got a piece, both failed after 2 minutes.
  const watch = async (from: number) => { const got: number[] = []; for (let n = from; n < from + 3; n++) { const f = await tc.vodSegment(51, 0, name(n), ac.signal); assert.ok(f); got.push(Math.round(firstPts(f!) / tc.SEG)) } return got }
  const t0 = Date.now()
  const [a, b] = await Promise.all([watch(0), watch(9)])
  assert.deepEqual(a, [0, 1, 2])
  assert.deepEqual(b, [9, 10, 11])
  assert.ok(Date.now() - t0 < 60_000, `both were served (${Date.now() - t0} ms)`)
})

test('two screens on a copied episode at different places both get their pieces, and the runs never overlap (B8)', { skip }, async () => {
  await tc.ensureHls(52, 0, await tc.probe(52, 0, whole(52, mkvSrc)), 0, false, whole(52, mkvSrc))
  const starts = startsOf(tc.vodPlaylist(52, 0)!)
  const ac = new AbortController()
  const watch = async (from: number) => { for (let n = from; n < from + 4; n++) { const f = await tc.vodSegment(52, 0, name(n), ac.signal); assert.ok(Math.abs(firstPts(f!) - starts[n]) < 0.06, `piece ${n} starts at ${firstPts(f!)}, the playlist says ${starts[n]}`) } }
  await Promise.all([watch(1), watch(Math.floor(starts.length / 2))])
})

for (const [id, src, what] of [[52, mkvSrc, 'an MKV'], [53, mp4Src, 'an MP4']] as const) {
  test(`every piece of a copied run from ${what} with B-frames starts where the playlist says (B44)`, { skip }, async () => {
    tc.stopJobsFor(id)
    const p = await tc.probe(id, 0, whole(id, src))
    await tc.ensureHls(id, 0, p, 0, false, whole(id, src))
    const kf = (await tc.keyframes(id, 0, src))!
    const starts = startsOf(tc.vodPlaylist(id, 0)!).map((s) => s + kf[0])
    const ac = new AbortController()
    // A seek into the middle starts a run there; the pieces after it come out of the same run, and each must begin on its
    // own keyframe. From an MP4 they used to come out one keyframe interval late, leaving a hole at the start of each.
    const n = starts.findIndex((t) => t > 40)
    for (const k of [n, n + 1, n + 2, n + 3]) {
      const f = await tc.vodSegment(id, 0, name(k), ac.signal)
      assert.ok(Math.abs(firstPts(f!) - starts[k]) < 0.06, `${what}: piece ${k} starts at ${firstPts(f!)}, the playlist says ${starts[k]}`)
    }
  })
}

test('trimming some episodes of a pack leaves the conversion of another episode alone (B43)', { skip }, async () => {
  const p = await tc.probe(54, 0, whole(54, mkvSrc))
  await tc.ensureHls(54, 0, p, 0, false, whole(54, mkvSrc))
  await tc.ensureHls(54, 1, p, 0, false, whole(54, mkvSrc))
  tc.stopJobsFor(54, [0])
  assert.equal(tc.vodPlaylist(54, 0), null, 'the trimmed episode is stopped')
  assert.ok(tc.vodPlaylist(54, 1), 'the one on screen carries on')
  assert.equal(existsSync(tc.jobDir(54, 0)), false)
  assert.equal(existsSync(tc.jobDir(54, 1)), true)
  assert.equal(existsSync(join(dir, 'keyframes', '54-1.json')), true, 'its keyframes are kept')
  assert.equal(existsSync(join(dir, 'keyframes', '54-0.json')), false)
})

test('a play stops the head cut of another episode of the same pack (B100)', { skip }, async () => {
  await tc.ensureHls(55, 0, await tc.probe(55, 0, whole(55, mkvSrc)), 0, false, { ...whole(55, mkvSrc), lowPriority: true })
  assert.equal(tc.buildHead(55, 0, 100, 60_000), 'building')
  assert.equal(tc.beginPlayback(55, 1), 1, 'episode 2 of the pack is pressed: the cut of episode 1 stands down')
})

test('a remux whose input gives up before the end of the download is let go, and its playlist is not ended there (B40)', { skip }, async () => {
  const p = await tc.probe(52, 0, whole(52, mkvSrc))
  await tc.ensureHls(56, 0, p, 0, false, { complete: false })
  const key = (j: { job: string }) => j.job.startsWith('56:0:')
  for (let i = 0; i < 200 && tc.hlsSummary().some(key); i++) await new Promise((r) => setTimeout(r, 100))
  assert.equal(tc.hlsSummary().some(key), false, 'the dead job is dropped, so the next request starts it again')
  assert.doesNotMatch(readFileSync(join(tc.jobDir(56, 0), 'index.m3u8'), 'utf8'), /ENDLIST/, 'the player does not take the download edge for the end')
})

test('a subtitle read of a file still arriving answers with what has arrived, at once (B95, I18)', { skip, timeout: 60_000 }, async () => {
  const t0 = Date.now()
  const { vtt, complete } = await tc.subtitleVtt(57, 0, 0, 0.5, 300)
  assert.equal(complete, false)
  const cues = (vtt.match(/-->/g) ?? []).length
  assert.ok(cues >= 10, `the cues before the download edge, ${cues} of them`)
  assert.ok(Date.now() - t0 < 15_000, 'not held at the edge until a five-minute timeout')
  // Asked again: the same reader, which has kept every cue it read.
  const again = await tc.subtitleVtt(57, 0, 0, 0.55, 300)
  assert.ok((again.vtt.match(/-->/g) ?? []).length >= cues)
  tc.stopJobsFor(57)
})

test('a stopped job that was being kept does not leave a timer that later stops the job replacing it (B39)', { skip }, async () => {
  const p = await tc.probe(58, 0, whole(58, mkvSrc))
  await tc.ensureHls(58, 0, p, 0, false, whole(58, mkvSrc))
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    tc.releaseHls(58, 0) // kept for keepHours once it stops
    tc.dropHls(58, 0) // and stopped now
    await tc.ensureHls(58, 0, p, 0, false, whole(58, mkvSrc)) // the same episode, played again
    // Thirteen hours of a player asking every nine minutes: nothing but this job's own timers may stop it.
    for (let i = 0; i < 90; i++) { assert.equal(tc.touchHls(58, 0), true, `still playing after ${i * 9} minutes`); mock.timers.tick(9 * 60_000) }
  } finally { mock.timers.reset() }
})

test('a play that joins a copy the prebuild made runs it at the play\'s priority (B38)', { skip }, async () => {
  const p = await tc.probe(59, 0, whole(59, mkvSrc))
  await tc.ensureHls(59, 0, p, 0, false, { ...whole(59, mkvSrc), lowPriority: true })
  const low = () => tc.hlsSummary().find((j) => j.job.startsWith('59:0:'))!.low
  assert.equal(low(), true, 'made in the background, below everything')
  await tc.ensureHls(59, 0, p, 0, false, whole(59, mkvSrc))
  assert.equal(low(), false, 'the play has it now')
})

test('an HDR source with no GPU is tone-mapped on the CPU, as before (I3)', { skip }, async () => {
  const p = await tc.probe(60, 0, whole(60, hdrSrc))
  assert.equal(p.hdr, true); assert.equal(p.hdrKind, 'pq')
  await tc.ensureHls(60, 0, p, 0, false, whole(60, hdrSrc))
  const f = await tc.vodSegment(60, 0, name(0), new AbortController().signal)
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', f!]).toString()
  assert.match(out, /^h264,yuv420p$/m, 'SDR 8-bit H.264 out of an HDR10 source')
  // Tone-mapped, not just cut to 8 bits: the PQ test picture read as if it were SDR averages about 121, mapped about 190.
  const yavg = Number(/YAVG=([\d.]+)/.exec(execFileSync('ffmpeg', ['-v', 'error', '-i', f!, '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-frames:v', '1', '-f', 'null', '-']).toString())?.[1])
  assert.ok(yavg > 160, `the picture went through the tone-map (average luma ${yavg})`)
  tc.stopJobsFor(60)
})

test('a remux of a download still arriving is held far ahead of the player, and carries on when the player catches up (I16)', { skip, timeout: 90_000 }, async () => {
  const p = await tc.probe(61, 0, whole(61, longSrc))
  await tc.ensureHls(61, 0, p, 0, false, { complete: false })
  const job = () => tc.hlsSummary().find((j) => j.job.startsWith('61:0:'))
  const last = () => { const m = [...readFileSync(join(tc.jobDir(61, 0), 'index.m3u8'), 'utf8').matchAll(/seg(\d{5})\.ts/g)].pop(); return m ? Number(m[1]) : -1 }
  const wait = async (ok: () => boolean, ms: number) => { for (const t = Date.now(); Date.now() - t < ms && !ok();) await new Promise((r) => setTimeout(r, 100)) }
  // Nobody has read anything yet: it is held once it is REMUX_LEAD pieces past the start, long before the end.
  await wait(() => !!job()?.paused, 40_000)
  assert.equal(job()?.paused, true, 'held')
  const held = last()
  assert.ok(held >= tc.REMUX_LEAD && held < tc.REMUX_LEAD + 5, `held at piece ${held}`)
  await new Promise((r) => setTimeout(r, 3000))
  assert.equal(last(), held, 'and it really is stopped: no piece in three seconds')
  // The player reads its way up to the edge: the remux carries on at once, from where it was.
  assert.equal(await tc.vodSegment(61, 0, name(held - tc.REMUX_RESUME), new AbortController().signal), undefined, 'served from disk by the caller, as before')
  assert.equal(job()?.paused, false, 'let go as soon as the player caught up')
  await wait(() => last() > held + 2, 20_000)
  assert.ok(last() > held + 2, 'it carries on')
  // And it is held again once it is that far ahead of the player once more, then finishes as the player reads on.
  await wait(() => !!job()?.paused, 40_000)
  assert.equal(job()?.paused, true)
  for (let n = held; n < 50 && job(); n += 5) { await tc.vodSegment(61, 0, name(n), new AbortController().signal); await new Promise((r) => setTimeout(r, 300)) }
  await wait(() => /ENDLIST/.test(readFileSync(join(tc.jobDir(61, 0), 'index.m3u8'), 'utf8')), 40_000)
  assert.match(readFileSync(join(tc.jobDir(61, 0), 'index.m3u8'), 'utf8'), /ENDLIST/, 'the whole episode, nothing lost across the holds')
  const pieces = [...readFileSync(join(tc.jobDir(61, 0), 'index.m3u8'), 'utf8').matchAll(/#EXTINF:([\d.]+)/g)].reduce((a, m) => a + Number(m[1]), 0)
  assert.ok(Math.abs(pieces - 300) < 1, `the pieces add up to the episode (${pieces} s)`)
  tc.stopJobsFor(61)
})
