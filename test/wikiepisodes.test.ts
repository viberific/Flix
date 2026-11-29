// Episode summaries read out of a Wikipedia "List of ... episodes" page.
import { test } from 'node:test'
import assert from 'node:assert/strict'
process.env.LOG_LEVEL = 'fatal'
process.env.WIKI_URL = ''
const { episodesFromWikitext, plainWiki } = await import('../src/wikiepisodes.ts')

const PAGE = `{{Infobox television}}
== Series overview ==
{{Television episodes|1=...}}

== Episodes ==
=== Season 1 (2019) ===
{{Episode table |background=#2f4f4f |overall=5 |season=5 |title=5 |aux1=10 |episodes=
{{Episode list
 |EpisodeNumber = 1
 |EpisodeNumber2 = 1
 |Title = "Pilot"
 |DirectedBy = [[Jane Doe]]
 |ShortSummary = A [[detective]] with a past arrives in a small town and meets a [[Mayor|local official]] who is hiding something.<ref name="a">Some source</ref>
 |LineColor = 2f4f4f
}}
{{Episode list
 |EpisodeNumber = 2
 |EpisodeNumber2 = 2
 |Title = {{nowrap|"The Second One"}}
 |ShortSummary = Too short.
}}
}}

=== Season 2 (2021) ===
{{Episode list
 |EpisodeNumber = 3
 |EpisodeNumber2 = 1
 |Title = "Return"
 |ShortSummary = The town reacts to the news from the end of the first season, and ''everyone'' has a different explanation for what happened.
}}
`

test('episodes come out with their season, title and a plain-text summary', () => {
  const eps = episodesFromWikitext(PAGE)
  assert.equal(eps.length, 3)
  assert.deepEqual([eps[0].season, eps[0].episode, eps[0].name], [1, 1, 'Pilot'])
  assert.equal(eps[0].overview, 'A detective with a past arrives in a small town and meets a local official who is hiding something.')
  assert.equal(eps[1].name, 'The Second One')
  assert.equal(eps[1].overview, null, 'a stub of a summary is not kept')
  assert.deepEqual([eps[2].season, eps[2].episode], [2, 1], 'the episode number is the one within its season')
  assert.ok(!/''|\[\[|<ref/.test(eps[2].overview!))
})

test('markup is stripped to readable text', () => {
  assert.equal(plainWiki("[[A|B]] and '''bold'''{{cite web|x=1}}<ref>y</ref>."), 'B and bold.')
})

test('a page with no episode templates gives nothing', () => {
  assert.deepEqual(episodesFromWikitext('A stub.'), [])
})
