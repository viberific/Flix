import { config } from './config.ts'
import { db, now } from './db.ts'
import { bareName, getDetails } from './details.ts'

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
/** Bumped when what is picked out changes (2: the cast, 3: a show's article found by more of its names), so facts kept from
    before are read again. */
const FACTS_V = 3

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

// Accents go (Shōgun is "Shogun" on BTN), and the bracketed note ("(2005)", "(TV series)") is not part of the name.
const norm = (t: string) => t.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\(.*?\)/g, '').replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
const IS_SHOW = /tv series|television|miniseries|web series/i

/** The names Wikipedia files a show under, most likely first, from BTN's name ("Doctor Who (2005)", "The Office (US)"). */
export function articleTitles(series: string, year?: number | null): string[] {
  const bare = bareName(series)
  const tag = /[([]\s*([^)\]]+?)\s*[)\]]\s*$/.exec(series)?.[1] ?? ''
  const y = /^\d{4}$/.test(tag) ? tag : year ? String(year) : ''
  const where = tag === 'US' ? 'American' : tag === 'UK' || tag === 'GB' ? 'British' : tag === 'AU' ? 'Australian' : tag === 'CA' ? 'Canadian' : tag === 'NZ' ? 'New Zealand' : ''
  const out = [where && `${bare} (${where} TV series)`, y && `${bare} (${y} TV series)`, `${bare} (TV series)`, bare]
  return [...new Set(out.filter(Boolean))]
}

/** Find the show's article and read it. Null when there is no article that reads as a television show. */
export async function fromWikipedia(name: string, year?: number | null): Promise<Facts | null> {
  const base = config.wikiUrl
  if (!base) return null
  const want = norm(name)
  // Asked by name first: the article usually is just the show's name, or the name with "(TV series)" after it. One call says
  // which of them exist (and where a redirect leads), so a show whose search results are all its seasons and episodes
  // ("Doctor Who series 4") is still found.
  const tries = articleTitles(name, year)
  let pick: string | null = null
  try {
    const q = (await getJson(`${base}/w/api.php?action=query&titles=${encodeURIComponent(tries.join('|'))}&redirects=1&prop=info&format=json&formatversion=2`))?.query
    const to = new Map<string, string>()
    for (const r of [...(q?.normalized ?? []), ...(q?.redirects ?? [])]) to.set(r.from, r.to)
    const found = new Set<string>((q?.pages ?? []).filter((p: any) => !p.missing && !p.invalid).map((p: any) => String(p.title)))
    for (const t of tries) {
      let r = t; for (let i = 0; i < 3 && to.has(r); i++) r = to.get(r)!
      if (found.has(r) && norm(r) === want) { pick = r; break }
    }
  } catch (e) { if (/wikipedia (429|5\d\d)/.test(String((e as Error).message))) throw e } // busy: tried again next time
  if (!pick) {
    const q = encodeURIComponent(`${bareName(name)} television series`)
    const hits: { title: string; snippet?: string }[] = (await getJson(`${base}/w/api.php?action=query&list=search&srsearch=${q}&srlimit=8&format=json&formatversion=2`))?.query?.search ?? []
    // The article is named for the show ("Severance (TV series)"): the title must be the show's name, apart from a bracketed note.
    pick = (hits.find((h) => norm(h.title) === want && IS_SHOW.test(h.title + ' ' + (h.snippet ?? ''))) ?? hits.find((h) => norm(h.title) === want))?.title ?? null
  }
  if (!pick) return null
  const page = (await getJson(`${base}/w/api.php?action=query&prop=extracts&explaintext=1&exsectionformat=wiki&redirects=1&titles=${encodeURIComponent(pick)}&format=json&formatversion=2`))?.query?.pages?.[0]
  const text: string = page?.extract ?? ''
  // Not a show (a film, a person, a place of the same name): the opening says what the article is about.
  if (!/television|tv series|web series|miniseries|anime|sitcom|drama series/i.test(text.slice(0, 700))) return null
  const facts = factsFromArticle(text)
  if (!facts.length) return null
  return { facts, source: { name: 'Wikipedia', url: `${base}/wiki/${encodeURIComponent(String(page.title ?? pick).replace(/ /g, '_'))}` } }
}

/** The first sentences of a text, up to about `max` characters, never cut mid-sentence (unless one sentence is all there is). */
function lead(text: string, max = 300): string {
  const ss = sentences(text.replace(/<[^>]+>/g, ' '))
  let out = ''
  for (const s of ss) { if (out && (out + ' ' + s).length > max) break; out = out ? out + ' ' + s : s }
  return out.length > max + 60 ? out.slice(0, max).replace(/\s+\S*$/, '') + '…' : out
}

/**
 * What the show's own listing says (TMDB, or TVmaze), for a show Wikipedia has nothing on: what it is about and who is in
 * it. The facts card is one of the first download's three things, and it used to be left out whenever Wikipedia had no
 * article it could match -- most of the time, for some libraries.
 */
export function listingFacts(d: { overview: string | null; cast: { name: string; role: string }[]; year: number | null } | null): Fact[] {
  if (!d) return []
  const out: Fact[] = []
  if (d.overview && d.overview.trim().length >= 40) out.push({ tag: 'The story', text: lead(d.overview) })
  const cast = d.cast.filter((c) => c.name).slice(0, 4).map((c) => (c.role ? `${c.name} as ${c.role}` : c.name))
  if (cast.length) out.push({ tag: 'The cast', text: `Starring ${cast.length > 1 ? cast.slice(0, -1).join(', ') + ' and ' + cast[cast.length - 1] : cast[0]}${d.year ? `, first shown in ${d.year}` : ''}.` })
  return out
}

const DAY = 86400
/** Facts for a show. Wikipedia's are read once and kept (a month when there are some, three days when there are none); a show
    it has none for gets what its own listing says, read fresh each time (it can arrive after the article was looked for). */
export async function factsFor(seriesId: number): Promise<Facts> {
  const listing = (): Facts => {
    const facts = listingFacts(getDetails(seriesId))
    return { facts, source: facts.length ? { name: config.tmdb.apiKey ? 'TMDB' : 'TVmaze', url: '' } : null, v: FACTS_V }
  }
  const row = db.prepare('SELECT json, fetched_at FROM show_facts WHERE series_id = ?').get(seriesId) as { json: string; fetched_at: number } | undefined
  if (row) {
    const f = JSON.parse(row.json) as Facts
    if (f.v === FACTS_V && now() - row.fetched_at < (f.facts.length ? 30 * DAY : 3 * DAY)) return f.facts.length ? f : listing()
  }
  const name = (db.prepare('SELECT series FROM releases WHERE series_id = ? LIMIT 1').get(seriesId) as { series: string } | undefined)?.series
  let out: Facts = { facts: [], source: null, v: FACTS_V }
  if (name) {
    try { const w = await fromWikipedia(name, getDetails(seriesId)?.year); if (w) out = { ...w, v: FACTS_V } } catch { // unreachable or busy right now: try again next time, keep what there was
      const kept = row ? (JSON.parse(row.json) as Facts) : null
      return kept?.facts.length ? kept : listing()
    }
  }
  db.prepare('INSERT INTO show_facts (series_id, json, fetched_at) VALUES (?,?,?) ON CONFLICT(series_id) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at').run(seriesId, JSON.stringify(out), now())
  return out.facts.length ? out : listing()
}
