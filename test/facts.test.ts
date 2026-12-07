// The "did you know" facts for the first-download screen: picked out of a show's Wikipedia text (sections written as "== Heading ==").
import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.LOG_LEVEL = 'fatal'
process.env.WIKI_URL = '' // never leaves the machine
const { factsFromArticle } = await import('../src/facts.ts')

const ARTICLE = `Slow Horses is a British spy thriller television series based on the novels by Mick Herron.

== Premise ==
The series follows a group of disgraced MI5 agents who have been exiled to a run-down office in London known as Slough House.

== Production ==
=== Development ===
The series was ordered in 2020 after a bidding war between several streamers, and the first season was filmed on location in London during the pandemic.[3] Gary Oldman was cast as the sloppy but brilliant Jackson Lamb.

=== Filming ===
| Season | Start | End |
| 1 | 2020 | 2021 |

== Reception ==
Critics praised the writing and Oldman's performance, with the first season holding a near-perfect score on review aggregators.[12] Audiences grew with every season.

== Controversy ==
A scene in the second season drew complaints from viewers who said it misrepresented how intelligence services work, prompting a public statement from the production.

== Cast and characters ==
Gary Oldman as Jackson Lamb, the slovenly, flatulent and brilliant head of Slough House, who protects his agents in his own way.

== Cast ==
Short.

== References ==
1. Something that is not worth reading at all because it is only a reference line and not prose.
`

test('facts come from the sections worth reading, each labelled, with citations stripped', () => {
  const facts = factsFromArticle(ARTICLE)
  const tags = facts.map((f) => f.tag)
  assert.ok(tags.includes('Controversy') && tags.includes('Behind the scenes') && tags.includes('How it landed'), `got ${tags.join(', ')}`)
  assert.ok(facts.every((f) => !/\[\d+\]/.test(f.text)), 'citation marks are gone')
  assert.ok(facts.every((f) => f.text.length >= 60 && f.text.length <= 340), 'each fact is a readable length')
  assert.ok(!facts.some((f) => f.text.startsWith('|')), 'table rows are not facts')
  assert.ok(tags.includes('The cast'), 'the cast, from a long line of its cast section')
  assert.ok(!facts.some((f) => f.text === 'Short.'), 'a cast section with nothing to say gives nothing')
})

test('kinds are mixed rather than read out in a block, and the list is capped', () => {
  const facts = factsFromArticle(ARTICLE)
  assert.ok(facts.length <= 8)
  assert.equal(new Set(facts.slice(0, 3).map((f) => f.tag)).size, Math.min(3, new Set(facts.map((f) => f.tag)).size))
})

test('an article with nothing to say gives no facts', () => {
  assert.deepEqual(factsFromArticle('A stub about a show.\n\n== References ==\n1. Nothing.\n'), [])
})
