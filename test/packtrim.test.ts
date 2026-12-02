import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DB_PATH = ':memory:'
const { trimUnderPressure, trimTriggerPct } = await import('../src/packtrim.ts')
const { config } = await import('../src/config.ts')

const GB = 1e9
const vol = (freeGb: number, totalGb = 100) => { let free = freeGb * GB; return { read: () => ({ free, total: totalGb * GB }), give: (g: number) => { free += g * GB } } }
const cand = (id: number, addedAt: number, gb = 2) => ({ torrentId: id, hash: `h${id}`, addedAt, files: [{ index: 0, label: 'S01E01', bytes: gb * GB }] })

test('trim trigger: the prune threshold when it is on, else the Getting low level', () => {
  const was = config.pruneFreePct
  config.pruneFreePct = 0; assert.equal(trimTriggerPct(), config.warnFreePct)
  config.pruneFreePct = 8; assert.equal(trimTriggerPct(), 8)
  config.pruneFreePct = was
})

test('trim: nothing happens while there is room', async () => {
  const v = vol(50), asked: number[] = []
  const r = await trimUnderPressure([cand(1, 1)], { free: v.read, trim: async (c) => { asked.push(c.torrentId) } })
  assert.deepEqual(r, []); assert.deepEqual(asked, [])
})

test('trim: low space trims oldest pack first and stops at the target', async () => {
  const was = { f: config.pruneFreePct, t: config.pruneTargetPct }
  config.pruneFreePct = 5; config.pruneTargetPct = 10
  try {
    const v = vol(3), asked: number[] = []
    const r = await trimUnderPressure([cand(2, 200, 4), cand(1, 100, 4), cand(3, 300, 4)], { free: v.read, trim: async (c) => { asked.push(c.torrentId); v.give(4) } })
    assert.deepEqual(asked, [1, 2]) // 3% -> 7% -> 11%
    assert.deepEqual(r, [1, 2])
  } finally { config.pruneFreePct = was.f; config.pruneTargetPct = was.t }
})

test('trim: unreadable disk deletes nothing; a refused trim moves on; unreflected space stops the pass', async () => {
  const asked: number[] = []
  assert.deepEqual(await trimUnderPressure([cand(1, 1)], { free: () => null, trim: async (c) => { asked.push(c.torrentId) } }), [])
  assert.deepEqual(asked, [])
  const was = config.pruneFreePct; config.pruneFreePct = 5
  try {
    const v = vol(3)
    const r = await trimUnderPressure([cand(1, 1), cand(2, 2), cand(3, 3)], { free: v.read, trim: async (c) => { if (c.torrentId === 1) throw new Error('no'); asked.push(c.torrentId) } })
    assert.deepEqual(r, [2]); assert.deepEqual(asked, [2]) // space never changed: stops after one
  } finally { config.pruneFreePct = was }
})
