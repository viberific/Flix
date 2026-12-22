import { config } from './config.ts'

/** Automatic source selection: the family never sees a list of releases. */
export interface Cand {
  torrent_id: number; resolution: string | null; codec: string | null
  seeders: number | null; size: number | null; on_server: boolean
  /** Of a copy on the box: seen all here, not one still being fetched (file_done in wanted.ts). */
  whole?: boolean
  /** Set when BTN no longer serves this release's .torrent: it is never picked again, whatever its cached seeders say. */
  dead?: number | boolean | null
  /** When BTN published it: between two copies of the same episode, the newer one is the one still being talked about. */
  time?: number | null
  /** The release's own name: the only place the tracker says anything about the audio inside the file. */
  release_name?: string | null
}

/**
 * Whether a release's name says it carries English sound. The tracker has no audio field at all, so the name is the
 * only evidence there is: a group that includes the dub writes "Dual Audio", "Eng Dub" or "English" in it. This is
 * a guess and it can be wrong both ways -- a name that says nothing may still be a dub, and one that says "Dual Audio"
 * may carry a bad one -- so it is only ever used to break a tie, never to overrule resolution or a living source.
 *
 * "English subtitles" is not English sound, and neither is a name that only says "Subs": both are excluded, or every
 * anime release would claim to be a dub.
 */
export function saysEnglish(name?: string | null): boolean {
  const n = String(name ?? '')
  if (!n) return false
  // Take out the subtitle markers first, so "Dual Audio ... Eng Subs" still counts on its audio and "Eng Subs" alone does not.
  const sound = n.replace(/\b(?:eng(?:lish)?|multi)[\s._-]*sub(?:s|bed|title[sd]?)?\b/gi, ' ')
  // "MULTi" on its own is how a multi-language release is named; in a name with dots either side, \b does not fire.
  if (/(?:^|[.\s_-])multi(?:[.\s_-]|$)/i.test(sound)) return true
  return /\bdual[\s._-]*audio\b|\b(?:eng(?:lish)?|multi)[\s._-]*(?:dub(?:bed)?|audio)\b|\b(?:eng|dub)\b|(?:^|[.\s_-])english(?:[.\s_-]|$)/i.test(sound)
}

/** 0 = 1080p (preferred), 1 = 720p, 2 = anything else, 3 = 4K: a last resort, because it takes far more disk than the rest. */
/**
 * What playing this release costs the box. 0 needs no conversion at all: H.264 at 1080p or below is either played
 * as it is or has its picture copied into MP4. 1 has to be re-encoded (HEVC, older codecs). 2 is 4K, which is
 * never chosen: the box streams 1080p, so a 4K release is a much bigger download for a picture that is downscaled.
 */
export function convertCost(c: { codec?: string | null; resolution?: string | null }): number {
  const res = (c.resolution ?? '').toLowerCase()
  if (/2160|4k|uhd/.test(res)) return 2
  return /264|avc/i.test(c.codec ?? '') ? 0 : 1
}

export function tierOf(res?: string | null): number {
  const r = (res ?? '').toLowerCase()
  if (/2160|4k|uhd/.test(r)) return 3
  if (/1080/.test(r)) return 0
  if (/720/.test(r)) return 1
  return 2
}
export const qualityLabel = (res?: string | null) => ['1080p', '720p', 'SD', '4K'][tierOf(res)]

/** A release is "alive" if somebody is seeding it, or we already hold the complete file. */
export const isAlive = (c: Cand) => c.on_server || (!c.dead && (c.seeders ?? 0) > 0)

/**
 * Two files whose sizes land in the same 25 MB bin count as the same size. Sizes are what the tracker reported for a
 * listing that may be months old and for a file cut by a different group; a few KB apart is noise, not a difference.
 * A bin rather than a pairwise "within 5%" test, because a comparator that is not transitive makes the sort's result
 * depend on the order the rows came back in.
 */
const SIZE_BIN = 25 * 1024 * 1024
const sizeBin = (n: number | null | undefined) => (n == null ? Infinity : Math.floor(n / SIZE_BIN))

/** Seeders past which more stop helping: the box's own line, not the swarm, is then the limit. */
export const LINE_FULL_AT = 10

/**
 * How long this copy should take to download, as the size it would be if the box's line ran at full speed. A torrent
 * with LINE_FULL_AT seeders or more fills the line, so its cost is its size; below that each seeder is assumed to give
 * an equal share, so 2 seeders take five times as long as 10. So 8 GB with 99 seeders (8 GB) beats 3 GB with 2
 * (15 GB), and 3 GB with 12 (3 GB) beats 8 GB with 99. One number per copy, so the sort is the same whatever order the
 * rows come in. It is an estimate from BTN's cached seeder counts, not a measurement.
 */
export function downloadCost(c: { size?: number | null; seeders?: number | null }): number {
  if (c.size == null) return Infinity
  const s = Math.max(1, Math.min(LINE_FULL_AT, c.seeders ?? 0))
  return c.size * (LINE_FULL_AT / s)
}

/**
 * How much slower a picture below 1080p has to be to lose: a 720p copy is chosen over a 1080p one only when it should
 * arrive more than 4 times sooner, SD only when 16 times. 1080p is the picture the family wants, so it is worth waiting
 * for -- but not for ever: a 1080p with a seeder or two can take hours where a well-shared 720p takes minutes. With
 * typical sizes (1080p about twice a 720p's), a 1080p with 6 or more seeders beats any 720p.
 */
export const RES_WEIGHT = [1, 4, 16, 16] as const
/**
 * What one copy costs to choose: its estimated download (downloadCost) weighted by its picture (RES_WEIGHT), and by 4
 * again when its picture would have to be re-encoded (only possible with conversions allowed: in copy-only mode such a
 * copy is never a candidate), so a quicker HEVC does not beat an H.264 that plays as it is. One number per copy, so the
 * order never depends on which other copies are listed.
 */
export const pickCost = (c: Cand) => downloadCost(c) * RES_WEIGHT[tierOf(c.resolution)] * (convertCost(c) === 1 ? 4 : 1)

/**
 * Best source for one episode:
 * what we already have on disk (instant start, no download); then a living source beats a dead one (4K only when nothing
 * else is alive); then sharpness and download speed together (pickCost: 1080p unless a lower picture is far quicker); then
 * a name saying English sound; then H.264 (plays without heavy transcoding); then most seeders; then the newest.
 */
export function pickRelease<T extends Cand>(cands: T[]): T | undefined {
  // In copy-only mode a release that would need the picture re-encoded is not a candidate at all: it is never
  // downloaded, so the box never spends the CPU this mode exists to save. An episode with no such release simply
  // has no source, which is honest -- the alternative was downloading gigabytes to convert them.
  const off = config.transcode.mode === 'off'
  const usable = off ? cands.filter((c) => convertCost(c) === 0) : cands
  // 4K is only ever a fallback for an episode with nothing else alive: it is a much larger download for a picture
  // the box caps at 1080p anyway, so it is never worth choosing over a 1080p release.
  const not4k = usable.filter((c) => convertCost(c) < 2)
  // A copy already on the box is never filtered out: the rules above are about what is worth DOWNLOADING, and it costs no
  // download. An HEVC or 4K copy fetched before copy-only became the default (0.3.164) was dropped here, a fresh H.264
  // copy was chosen in its place, and the episode got the first-download screen though it had been on the box for weeks.
  // The box plays it as it plays any file the device cannot take (converted, see transcode.ts).
  const held = cands.filter((c) => c.on_server)
  const pool = held.length ? held : off ? usable : not4k.some(isAlive) ? not4k : usable
  return [...pool].sort((a, b) =>
    // A copy already on the box wins outright. It starts at once, and anything else is a fresh download: ranked below
    // resolution and the English tag, a sharper or English-named copy listed after this one was downloaded took the
    // episode over, and the player put the first-download screen over an episode that was on the box all along.
    Number(!a.on_server) - Number(!b.on_server) ||
    // ...and of two on it, one that is all here before one still arriving: that one is a download, however sharp.
    Number(!a.whole) - Number(!b.whole) ||
    Number(!isAlive(a)) - Number(!isAlive(b)) ||
    // With the picture never re-encoded, the cheapest thing to play wins before the sharpest: a 720p H.264 is
    // copied in seconds, where a 1080p HEVC would need a full encode. Otherwise resolution leads, as it always has.
    (off ? convertCost(a) - convertCost(b) : 0) ||
    // Sharpness and speed weighed together (pickCost): 1080p leads, but a 720p that would arrive more than four times
    // sooner -- a 1080p with one or two seeders against a healthy 720p -- wins. Estimates in the same 25 MB bin are the
    // same download.
    sizeBin(pickCost(a)) - sizeBin(pickCost(b)) ||
    // A release whose name says it has English sound wins a tie, because a dub that is not there cannot be switched to.
    // A tie only: it never costs a sharper copy, a faster one or a living one.
    Number(!saysEnglish(a.release_name)) - Number(!saysEnglish(b.release_name)) ||
    (off ? 0 : convertCost(a) - convertCost(b)) ||
    // Still level: the swarm decides, most seeders first, then the newest release (a stale listing is the one whose
    // torrent has quietly been deleted).
    (b.seeders ?? 0) - (a.seeders ?? 0) ||
    (b.time ?? 0) - (a.time ?? 0) ||
    (a.size ?? Infinity) - (b.size ?? Infinity) ||
    a.torrent_id - b.torrent_id,
  )[0]
}
