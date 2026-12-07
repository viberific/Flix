// When YouTube offers no single MP4 with picture and sound (or refuses the box's own requests for the bytes), the TV used to
// get no trailer at all. yt-dlp is then asked to download the trailer itself, and the box keeps and serves that file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'flix-ytdl-'))
process.env.DATA_DIR = dir
process.env.DB_PATH = ':memory:'
// A stand-in yt-dlp: asked where the single file is (-J), it says there is none, as YouTube now often has none; asked to
// download, it writes the file where -o says (with %(ext)s filled in), as the real one does after joining picture and sound.
const fake = join(dir, 'yt-dlp')
writeFileSync(fake, `#!/bin/sh
for a in "$@"; do if [ "$a" = "-J" ]; then echo "ERROR: [youtube] $last: Requested format is not available" >&2; exit 1; fi; last="$a"; done
out=""; prev=""
for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done
echo "$out" >> ${dir}/calls
f=$(echo "$out" | sed 's/%(ext)s/mp4/'); printf 'whole trailer' > "$f"
`)
chmodSync(fake, 0o755)
process.env.YTDLP_PATH = fake

test('with no single file to pass through, yt-dlp downloads the trailer itself and the box keeps it', async () => {
  const { trailerHead, keepTrailer, keptTrailer, downloadTrailer } = await import('../src/ytdirect.ts')
  const id = 'zyxwvutsrqp'
  await assert.rejects(trailerHead(id), 'nothing to pass through')
  assert.equal(await downloadTrailer(id), true, 'downloaded by yt-dlp')
  const kept = keptTrailer(id)
  assert.ok(kept, 'kept on the box')
  assert.equal(readFileSync(kept!.path, 'utf8'), 'whole trailer', 'the file yt-dlp wrote (ffmpeg could not level a fake one, so it is kept as it came)')
  assert.match(readFileSync(join(dir, 'calls'), 'utf8'), /zyxwvutsrqp\.dl\.%\(ext\)s/, 'written beside the kept trailers, then renamed')
  // keepTrailer (what the TV's highlight asks for ahead) falls back the same way.
  const id2 = 'abcdefghij2'
  await keepTrailer(id2)
  assert.ok(keptTrailer(id2), 'kept ahead of the hold too')
})
