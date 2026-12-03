/**
 * The genre pills on Discover.
 *
 * BTN tags a show with whatever its source calls it, so the raw list is long, overlapping and uneven ("Sci-Fi" and "Science
 * Fiction", "Kids" and "Children", a dozen with one show each). Discover shows a short, fixed set instead; each pill covers
 * every raw genre listed beside it. A show with none of them (a pure "Music" or "Sport" show) is still under Every genre
 * and in search -- it just has no pill of its own. The home rows use their own one-genre-each rule (primaryGenre in networks.ts).
 */
export const DISCOVER_GENRES: [label: string, raw: string[]][] = [
  ['Drama', ['drama', 'soap', 'melodrama']],
  ['Comedy', ['comedy', 'sitcom']],
  ['Crime & Mystery', ['crime', 'mystery', 'thriller', 'detective', 'suspense']],
  ['Sci-Fi & Fantasy', ['science fiction', 'sci-fi', 'sci-fi & fantasy', 'fantasy', 'supernatural']],
  ['Action & Adventure', ['action', 'adventure', 'action & adventure', 'western', 'war', 'war & politics']],
  ['Horror', ['horror']],
  ['Romance', ['romance']],
  ['Documentary', ['documentary', 'history', 'biography', 'news', 'nature', 'true crime']],
  ['Reality & Talk', ['reality', 'reality-tv', 'game show', 'talk show', 'talk', 'variety', 'competition']],
  ['Animation', ['animation', 'anime']],
  ['Family & Kids', ['family', 'kids', 'children']],
]

const norm = (g: string) => g.trim().toLowerCase()

/** The pills to show: only those at least one of the given shows falls under, in the fixed order above. */
export function discoverGenres(showGenres: string[][]): string[] {
  const seen = new Set(showGenres.flat().map(norm))
  return DISCOVER_GENRES.filter(([, raw]) => raw.some((g) => seen.has(g))).map(([label]) => label)
}

/** Whether a show with these genres is under the pill `label`. A label that is not one of the pills is read as a raw genre, so an old link still works. */
export function inDiscoverGenre(genres: string[], label: string): boolean {
  const want = norm(label)
  const group = DISCOVER_GENRES.find(([l]) => norm(l) === want)
  const set = group ? new Set(group[1]) : new Set([want])
  return genres.some((g) => set.has(norm(g)))
}
