// Profile PINs guard "switch to this profile" on a shared device. These pin the rules that matter: the PIN is never
// stored as somebody typed it, a kids profile is not exempt, and the lockout after repeated guesses is on disk so
// restarting the app does not hand anyone a fresh five tries.
import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DB_PATH = ':memory:'
process.env.LOG_LEVEL = 'silent'

const { createUser, hasPin, isChild, pinOk, setPin, login, resetLoginLimits } = await import('../src/auth.ts')
const { db } = await import('../src/db.ts')

const idOf = (name: string) => (db.prepare('SELECT id FROM users WHERE name = ?').get(name) as any).id as number
const row = (id: number) => db.prepare('SELECT * FROM users WHERE id = ?').get(id) as any

createUser('Parent', 'a password', true)
createUser('Sam', '', false, ['TV-Y', 'TV-G', 'TV-PG']) // a kids profile: not an admin, and TV-MA is off

test('a kids profile can have a PIN, and it is not exempt from it', async () => {
  const kid = idOf('Sam')
  const r = row(kid)
  assert.equal(isChild(r.is_admin, ['TV-Y', 'TV-G', 'TV-PG']), true, 'this account is a kids profile')
  assert.equal(hasPin(kid), false, 'and it starts with none')
  setPin(kid, '4321')
  assert.equal(hasPin(kid), true)
  assert.equal(await pinOk(kid, undefined), false, 'switching to it asks for the PIN like any other profile')
  assert.equal(await pinOk(kid, '4321'), true)
})

test('the PIN is stored hashed, and never the digits', async () => {
  const kid = idOf('Sam')
  setPin(kid, '987654')
  const stored = row(kid).pin_hash as string
  assert.ok(stored && stored.length > 32)
  assert.equal(stored.includes('987654'), false, 'the digits must not appear in what is stored')
  assert.match(stored, /^[0-9a-f]+:[0-9a-f]+$/, 'salt:hash, the same shape the passwords use')
  // The same PIN set twice does not produce the same stored value, which is the salt doing its job.
  const before = row(kid).pin_hash
  setPin(kid, '987654')
  assert.notEqual(row(kid).pin_hash, before)
})

test('a PIN that is not 4 to 8 digits is refused', async () => {
  const kid = idOf('Sam')
  for (const bad of ['123', '', '123456789', 'abcd']) assert.throws(() => setPin(kid, bad), /4 to 8 digits/)
})

test('five wrong guesses lock the profile, and the right PIN does not get through while it is locked', async () => {
  const kid = idOf('Sam')
  setPin(kid, '2468')
  db.prepare('DELETE FROM pin_fails').run()
  for (let i = 0; i < 5; i++) assert.equal(await pinOk(kid, '1111'), false)
  assert.equal(await pinOk(kid, '2468'), 'locked', 'a locked profile stays locked for the rest of the window')
  // The record is a row, not a variable in the process: that is what makes a restart harmless.
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM pin_fails WHERE user_id = ?').get(kid) as any).n, 5)
})

test('guesses older than the window do not count, and the right PIN clears the ones that do', async () => {
  const kid = idOf('Sam')
  setPin(kid, '1357')
  db.prepare('DELETE FROM pin_fails').run()
  const long = Date.now() - 700_000
  for (let i = 0; i < 4; i++) db.prepare('INSERT INTO pin_fails VALUES (?,?)').run(kid, long)
  assert.equal(await pinOk(kid, '1357'), true, 'four tries from yesterday evening are not four tries just now')
  for (let i = 0; i < 3; i++) assert.equal(await pinOk(kid, '0000'), false)
  assert.equal(await pinOk(kid, '1357'), true)
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM pin_fails WHERE user_id = ?').get(kid) as any).n, 0, 'a good PIN clears the record')
})

test('clearing a PIN opens the profile again', async () => {
  const kid = idOf('Sam')
  setPin(kid, '5555')
  assert.equal(hasPin(kid), true)
  setPin(kid, null)
  assert.equal(hasPin(kid), false)
  assert.equal(await pinOk(kid, undefined), true, 'no PIN means no asking')
  assert.equal(row(kid).pin_hash, null)
})

test('a kids profile with a PIN cannot be signed into by name alone: the PIN goes in the password box (B67)', async () => {
  const kid = idOf('Sam')
  setPin(kid, '8642')
  db.prepare('DELETE FROM pin_fails').run()
  resetLoginLimits()
  assert.deepEqual(await login('Sam', ''), { refused: 'pin' }, 'nothing typed: asked for the PIN')
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM pin_fails').get() as any).n, 0, 'and that is not counted as a wrong guess')
  assert.deepEqual(await login('Sam', '1111'), { refused: 'pin' })
  const ok = await login('Sam', '8642')
  assert.ok('token' in ok && ok.userId === kid, 'the right PIN signs in')
  setPin(kid, null)
  assert.ok('token' in await login('Sam', ''), 'without a PIN a kids profile still signs in by name')
})

test('wrong passwords are limited per name and per address, before any hashing, even sent all at once (B16)', async () => {
  createUser('Grown', 'right password', false, ['TV-MA'])
  resetLoginLimits()
  // Twenty guesses at once: only the first ten are checked, the rest refused as too many.
  const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => login('Grown', 'guess ' + i, '10.0.0.9')))
  assert.equal(burst.filter((r) => 'refused' in r && r.refused === 'wrong').length, 10)
  assert.equal(burst.filter((r) => 'refused' in r && r.refused === 'locked').length, 10)
  assert.deepEqual(await login('Grown', 'right password', '10.0.0.8'), { refused: 'locked' }, 'the name waits out the window, whoever asks')
  // Another name from the same address still gets in, until the address has had its fill.
  resetLoginLimits()
  assert.ok('token' in await login('Parent', 'a password', '10.0.0.9'))
  for (let i = 0; i < 30; i++) await login('nobody' + i, 'x', '10.0.0.7')
  assert.deepEqual(await login('Parent', 'a password', '10.0.0.7'), { refused: 'locked' }, 'thirty misses from one address lock that address')
  assert.ok('token' in await login('Parent', 'a password', '10.0.0.6'), 'and only that address')
  // A right password clears the name's count.
  resetLoginLimits()
  for (let i = 0; i < 9; i++) await login('Grown', 'nope')
  assert.ok('token' in await login('Grown', 'right password'))
  for (let i = 0; i < 9; i++) await login('Grown', 'nope')
  assert.ok('token' in await login('Grown', 'right password'), 'nine more misses are still under the limit')
})

test('five PIN guesses sent at once are five tries, not a free pass (B16)', async () => {
  const kid = idOf('Sam')
  setPin(kid, '2580')
  db.prepare('DELETE FROM pin_fails').run()
  const r = await Promise.all(['0001', '0002', '0003', '0004', '0005', '0006', '0007', '2580'].map((p) => pinOk(kid, p)))
  assert.equal(r.filter((x) => x === false).length, 5)
  assert.equal(r.filter((x) => x === 'locked').length, 3, 'the rest, the right one included, find it locked')
})
