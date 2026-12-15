import { config } from './config.ts'

/** Automatic source selection: the family never sees a list of releases. */
export interface Cand {
  torrent_id: number; resolution: string | null; codec: string | null
  seeders: number | null; size: number | null; on_server: boolean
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

/**
 * How fast a swarm can feed this box, in bands: 0 = healthy (10+ seeders), 1 = modest (3-9), 2 = thin (0-2).
 * A thin swarm is what makes a download crawl, whatever the file's size; past about ten seeders the box's own line is
 * the limit, so more seeders stop mattering and the smaller file is the faster one. Bands rather than raw counts, so
 * 48 against 50 seeders does not outrank a file a gigabyte smaller.
 */
export function swarmBand(seeders: number | null | undefined): number {
  const n = seeders ?? 0
  return n >= 10 ? 0 : n >= 3 ? 1 : 2
}

/**
 * Best source for one episode:
 * a living source beats a dead one; then 1080p beats 720p beats the rest, and 4K is only chosen when nothing else is alive;
 * then what we already have on disk (instant start); then H.264 (plays without heavy transcoding); then the copy that
 * downloads fastest: a healthier swarm first (swarmBand), then the smaller file, then most seeders; then the newest.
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
  const pool = off ? usable : not4k.some(isAlive) ? not4k : usable
  return [...pool].sort((a, b) =>
    Number(!isAlive(a)) - Number(!isAlive(b)) ||
    // With the picture never re-encoded, the cheapest thing to play wins before the sharpest: a 720p H.264 is
    // copied in seconds, where a 1080p HEVC would need a full encode. Otherwise resolution leads, as it always has.
    (off ? convertCost(a) - convertCost(b) : 0) ||
    tierOf(a.resolution) - tierOf(b.resolution) ||
    // Same resolution: a release whose name says it has English sound wins, because a dub that is not there cannot be
    // switched to however good the picture is. Below this line only, so it never costs a sharper copy or a living one.
    Number(!saysEnglish(a.release_name)) - Number(!saysEnglish(b.release_name)) ||
    Number(!a.on_server) - Number(!b.on_server) ||
    (off ? 0 : convertCost(a) - convertCost(b)) ||
    // Same resolution and same English question: the copy that arrives soonest wins. A thin swarm is slow however small
    // the file, so swarm health comes first; between equally healthy swarms the smaller file is here sooner --
    // but only when it really is smaller. Two copies a few KB apart are the same download, so the swarm decides:
    // most seeders first, then the newest release (a stale listing is the one whose torrent has quietly been deleted).
    swarmBand(a.seeders) - swarmBand(b.seeders) ||
    sizeBin(a.size) - sizeBin(b.size) ||
    (b.seeders ?? 0) - (a.seeders ?? 0) ||
    (b.time ?? 0) - (a.time ?? 0) ||
    (a.size ?? Infinity) - (b.size ?? Infinity) ||
    a.torrent_id - b.torrent_id,
  )[0]
}
