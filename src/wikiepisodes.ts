import { config } from './config.ts'

/**
 * Episode titles and summaries from Wikipedia's "List of <show> episodes", the third place Flix looks after TMDB and TVmaze.
 *
 * Those two are tried first and are better when they have the answer; this is for what they lack (a show TVmaze has no summaries
 * for, a new episode TMDB has not written up yet). Wikipedia's episode lists are written with one template per episode --
 * {{Episode list |EpisodeNumber2=3 |Title="..." |ShortSummary=... }} -- under a heading per season, which is what is read here.
 * A show with no such page, or a page laid out some other way, simply gives nothing back.
 */
export interface WikiEpisode { season: number; episode: number; name: string | null; overview: string | null }

/** Wiki markup to plain text: links to their label, templates and references dropped, emphasis removed. */
export function plainWiki(t: string): string {
  let s = t
  s = s.replace(/<ref[^>]*\/>/gi, '').replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '').replace(/<!--[\s\S]*?-->/g, '')
  s = s.replace(/\{\{\s*(?:nowrap|nobr|small|lang\|[^|}]*)\|([^{}]*)\}\}/gi, '$1')
  for (let i = 0; i < 4; i++) s = s.replace(/\{\{[^{}]*\}\}/g, '') // innermost first, a few levels deep
  s = s.replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').replace(/\[https?:\/\/\S+\s+([^\]]*)\]/g, '$1')
  s = s.replace(/'{2,5}/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
  return s.replace(/\s+/g, ' ').trim()
}

/** Every {{Episode list ...}} block in the text, as its named parameters, with the season heading it sits under. */
export function episodesFromWikitext(text: string): WikiEpisode[] {
  const out: WikiEpisode[] = []
  // Season 1 until a heading names one. Once one has, a heading at the same level or above that names no season
  // ("Specials", "Webisodes", "Home media") ends it: the specials under it were being counted as the season before's.
  let season: number | null = 1
  let seasonLevel = 0
  const re = /^(={2,5})\s*([^=\n]*?)\s*\1\s*$|\{\{\s*Episode list\b/gim
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m[1]) {
      const level = m[1].length
      const n = /^(?:Season|Series)\s+(\d+)/i.exec(m[2])
      if (n) { season = Number(n[1]); seasonLevel = level }
      else if (seasonLevel && level <= seasonLevel) season = null
      continue
    }
    // Read the block to its closing braces, counting nested templates and links so a pipe inside [[a|b]] is not a separator.
    let i = m.index + 2, depth = 1, start = i
    const params: string[] = []
    let sq = 0
    for (; i < text.length && depth > 0; i++) {
      const two = text.slice(i, i + 2)
      if (two === '{{') { depth++; i++ }
      else if (two === '}}') { depth--; i++ }
      else if (two === '[[') { sq++; i++ }
      else if (two === ']]') { sq--; i++ }
      else if (text[i] === '|' && depth === 1 && sq === 0) { params.push(text.slice(start, i)); start = i + 1 }
    }
    params.push(text.slice(start, i - 2))
    re.lastIndex = i
    const get = (k: RegExp) => { for (const p of params) { const eq = p.indexOf('='); if (eq > 0 && k.test(p.slice(0, eq).trim())) return p.slice(eq + 1) } return null }
    const num = get(/^EpisodeNumber2$/i) ?? get(/^EpisodeNumber$/i)
    const ep = Number(plainWiki(num ?? '').match(/\d+/)?.[0])
    if (!ep || season === null) continue
    const title = plainWiki(get(/^Title$/i) ?? '').replace(/^"|"$/g, '').replace(/^["“”]|["“”]$/g, '').trim()
    const sum = plainWiki(get(/^ShortSummary$/i) ?? get(/^Summary$/i) ?? '')
    out.push({ season, episode: ep, name: title || null, overview: sum.length >= 40 ? sum : null })
  }
  return out
}

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { 'user-agent': 'Flix/0.1 (home media server)', accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`wikipedia ${res.status}`)
  return res.json()
}
const norm = (t: string) => t.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim()

/** The show's episode list page, read and parsed. Empty when there is none or it holds no summaries. */
export async function wikiEpisodes(showName: string): Promise<WikiEpisode[]> {
  const base = config.wikiUrl
  if (!base) return []
  const q = encodeURIComponent(`List of ${showName} episodes`)
  const hits: { title: string }[] = (await getJson(`${base}/w/api.php?action=query&list=search&srsearch=${q}&srlimit=5&format=json&formatversion=2`))?.query?.search ?? []
  // Exactly "List of <show> episodes" (a disambiguation in brackets aside): "Lost" took "List of Lost Girl episodes".
  const want = norm(`List of ${showName} episodes`)
  const page = hits.find((h) => norm(h.title) === want)
  if (!page) return []
  const rev = (await getJson(`${base}/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&redirects=1&titles=${encodeURIComponent(page.title)}&format=json&formatversion=2`))?.query?.pages?.[0]
  const text: string = rev?.revisions?.[0]?.slots?.main?.content ?? ''
  return episodesFromWikitext(text)
}
