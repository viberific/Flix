import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DISCOVER_GENRES, discoverGenres, inDiscoverGenre } from '../src/genres.ts'

test('Discover offers a short fixed set of pills, however many raw genres BTN has', () => {
  const raw = ['Sci-Fi', 'Science Fiction', 'Kids', 'Children', 'Drama', 'Comedy', 'Crime', 'Mystery', 'Thriller', 'Anime', 'Animation', 'Music', 'Sport', 'Reality', 'Talk Show', 'Documentary', 'History', 'Horror']
  const pills = discoverGenres(raw.map((g) => [g]))
  assert.ok(pills.length <= DISCOVER_GENRES.length && pills.length < 12, pills.join(', '))
  assert.deepEqual(pills, ['Drama', 'Comedy', 'Crime & Mystery', 'Sci-Fi & Fantasy', 'Horror', 'Documentary', 'Reality & Talk', 'Animation', 'Family & Kids'])
})

test('a pill nobody falls under is not offered', () => {
  assert.deepEqual(discoverGenres([['Drama']]), ['Drama'])
  assert.deepEqual(discoverGenres([]), [])
})

test('a pill covers every raw genre listed under it, in any case', () => {
  assert.ok(inDiscoverGenre(['Science Fiction'], 'Sci-Fi & Fantasy'))
  assert.ok(inDiscoverGenre(['sci-fi'], 'Sci-Fi & Fantasy'))
  assert.ok(inDiscoverGenre(['Drama', 'Thriller'], 'Crime & Mystery'))
  assert.ok(!inDiscoverGenre(['Comedy'], 'Drama'))
})

test('an old link with a raw genre still filters by that genre', () => {
  assert.ok(inDiscoverGenre(['Music'], 'music'))
  assert.ok(!inDiscoverGenre(['Drama'], 'Music'))
})
