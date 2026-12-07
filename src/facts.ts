import { config } from './config.ts'
import { db, now } from './db.ts'

/**
 * "Did you know" facts for the screen shown while a first-time download runs.
 *
 * Where they come from, and why that and not something fancier: Flix has no way into social media, and invented trivia would
 * be worse than none. Wikipedia's article on a show, though, has sections written by people about exactly the things worth
 * reading while you wait -- how it was made, how it was received, what the fuss was about, what it won -- so the first
 * sentences of those sections are shown, each labelled by the kind of thing it is and credited. A show with no article (or one
 * that does not read as a TV show) gets no facts at all and the screen falls back to the episode's own summary.
 */
export interface Fact { tag: string; text: string }
export interface Facts { facts: Fact[]; source: { name: string; url: string } | null; v?: number }
/** Bumped when what is picked out changes (2: the cast), so facts kept from before are read again. */
const FACTS_V = 2

/** Which section headings are worth reading, the label each gets, and the order the labels are shown in. */
const KINDS: [RegExp, string][] = [
  [/controvers|criticism|backlash|dispute|lawsuit|censorship/i, 'Controversy'],
  // The people in it: a cast section's long lines ("Adam Scott as Mark Scout, a Lumon employee who...") and how they were cast.
  [/^cast\b|cast and characters|^characters|starring|casting/i, 'The cast'],
  [/production|development|conception|filming|writing|design|music|cinematograph|visual effects|origin|premise/i, 'Behind the scenes'],
  [/reception|critical|viewership|ratings|audience|response|fan|popularity/i, 'How it landed'],
  [/accolade|award|nomination|recognition/i, 'Awards'],
  [/legacy|cultural|influence|merchandis|in popular culture|spin-?off|remake/i, 'Beyond the show'],
]
const MAX_FACTS = 8, PER_KIND = 2

const clean = (t: string) => t.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim()
const sentences = (t: string) => clean(t).split(/(?<=[.!?])\s+(?=[A-Z0-9"“‘])/).filter(Boolean)

/** Pure: pick facts out of an article's plain text (sections written as "== Heading =="). */
export function factsFromArticle(text: string): Fact[] {
  const parts = text.split(/\n=+\s*([^=\n][^\n]*?)\s*=+\s*\n/)
  // parts: [intro, heading, body, heading, body, ...]
  const found = new Map<string, Fact[]>()
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const heading = parts[i], body = parts[i + 1]
    const kind = KINDS.find(([re]) => re.test(heading))?.[1]
    if (!kind) continue
    const lines = body.split('\n').map((l) => l.trim()).filter((l) => l.length > 80 && !l.startsWith('|') && !/^\W/.test(l))
    if (!lines.length) continue
    const ss = sentences(lines[0])
    let out = ''
    for (const s of ss) {
      if (s.length < 45 || s.length > 320) { if (!out) continue; else break }
      if (out && (out + ' ' + s).length > 340) break
      out = out ? out + ' ' + s : s
      if (out.length >= 140) break
    }
    if (out.length < 60) continue
    const list = found.get(kind) ?? found.set(kind, []).get(kind)!
    if (list.length < PER_KIND) list.push({ tag: kind, text: out })
  }
  const all: Fact[] = []
  for (const [, tag] of KINDS) all.push(...(found.get(tag) ?? []))
  // Mix the kinds rather than reading one kind out in a block: first of each, then the seconds.
  const firsts = KINDS.map(([, t]) => found.get(t)?.[0]).filter((x): x is Fact => !!x)
  const seconds = KINDS.map(([, t]) => found.get(t)?.[1]).filter((x): x is Fact => !!x)
  return [...firsts, ...seconds].slice(0, MAX_FACTS)
}

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { 'user-agent': 'Flix/0.1 (home media server)', accept: 'application/json' }, signal: AbortSignal.timeout(8_000) })
  if (!res.ok) throw new Error(`wikipedia ${res.status}`)
  return res.json()
}

const norm = (t: string) => t.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim()

/** Find the show's article and read it. Null when there is no article that reads as a television show. */
async function fromWikipedia(name: string): Promise<Facts | null> {
  const base = config.wikiUrl
  if (!base) return null
  const q = encodeURIComponent(`${name} television series`)
  const hits: { title: string; snippet?: string }[] = (await getJson(`${base}/w/api.php?action=query&list=search&srsearch=${q}&srlimit=6&format=json&formatversion=2`))?.query?.search ?? []
  const want = norm(name)
  // The article is named for the show ("Severance (TV series)"): the title must be the show's name, apart from a bracketed note.
  const pick = hits.find((h) => norm(h.title) === want && /tv series|television|miniseries|web series/i.test(h.title + ' ' + (h.snippet ?? '')))
    ?? hits.find((h) => norm(h.title) === want)
  if (!pick) return null
  const page = (await getJson(`${base}/w/api.php?action=query&prop=extracts&explaintext=1&exsectionformat=wiki&redirects=1&titles=${encodeURIComponent(pick.title)}&format=json&formatversion=2`))?.query?.pages?.[0]
  const text: string = page?.extract ?? ''
  // Not a show (a film, a person, a place of the same name): the opening says what the article is about.
  if (!/television|tv series|web series|miniseries|anime|sitcom|drama series/i.test(text.slice(0, 700))) return null
  const facts = factsFromArticle(text)
  if (!facts.length) return null
  return { facts, source: { name: 'Wikipedia', url: `${base}/wiki/${encodeURIComponent(String(page.title ?? pick.title).replace(/ /g, '_'))}` } }
}

const DAY = 86400
/** Facts for a show, read once and kept: a month when there are some, three days when there are none. */
export async function factsFor(seriesId: number): Promise<Facts> {
  const row = db.prepare('SELECT json, fetched_at FROM show_facts WHERE series_id = ?').get(seriesId) as { json: string; fetched_at: number } | undefined
  if (row) {
    const f = JSON.parse(row.json) as Facts
    if (f.v === FACTS_V && now() - row.fetched_at < (f.facts.length ? 30 * DAY : 3 * DAY)) return f
  }
  const name = (db.prepare('SELECT series FROM releases WHERE series_id = ? LIMIT 1').get(seriesId) as { series: string } | undefined)?.series
  let out: Facts = { facts: [], source: null, v: FACTS_V }
  if (name) {
    try { const w = await fromWikipedia(name); if (w) out = { ...w, v: FACTS_V } } catch { return row ? (JSON.parse(row.json) as Facts) : out } // unreachable right now: try again next time, keep what there was
  }
  db.prepare('INSERT INTO show_facts (series_id, json, fetched_at) VALUES (?,?,?) ON CONFLICT(series_id) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at').run(seriesId, JSON.stringify(out), now())
  return out
}
