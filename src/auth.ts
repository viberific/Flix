import { randomBytes, scrypt, scryptSync, timingSafeEqual, createHash, createHmac } from 'node:crypto'
import { promisify } from 'node:util'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { db, now } from './db.ts'
import { config } from './config.ts'
import { parseAllowed, type Allowed } from './ratings.ts'

export interface User { id: number; name: string; is_admin: number; allowed: Allowed; avatar?: string | null; prefs?: Prefs }

/** A person's own choices that follow them from device to device, kept apart for each kind of screen: the caption size
    picked on the TV is the TV's, and a phone keeps its own. Only the keys and values listed here are ever stored. */
export type Prefs = Record<string, string>
const PREF_PLATFORMS = ['tv', 'phone', 'computer', 'car'] as const
const PREF_VALUES: Record<string, readonly string[]> = { cueSize: ['s', 'm', 'l'] }
function prefOk(key: string, value: unknown): boolean {
  const [name, plat, extra] = key.split('.')
  return extra === undefined && (PREF_PLATFORMS as readonly string[]).includes(plat) && !!PREF_VALUES[name]?.includes(value as string)
}
function parsePrefs(raw: unknown): Prefs {
  try { const o = JSON.parse(String(raw ?? '{}')); return Object.fromEntries(Object.entries(o ?? {}).filter(([k, v]) => prefOk(k, v))) as Prefs } catch { return {} }
}

/** The little creatures a person can pick for their picture. The app draws each one from this id. */
export const AVATAR_IDS = ['fox', 'owl', 'cat', 'bunny', 'frog', 'whale', 'octopus', 'bee', 'panda', 'axolotl', 'raccoon', 'hedgehog'] as const

export function hashPassword(pw: string): string {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${scryptSync(pw, salt, 64).toString('hex')}`
}
const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, keylen: number) => Promise<Buffer>
/**
 * Checked on the thread pool, not the event loop: scryptSync took 30-80 ms of the one thread that answers every video
 * piece and status poll, so a few sign-in attempts a second stalled playback for everyone. Same parameters as
 * hashPassword (scrypt's defaults, 64 bytes), so every stored hash still checks.
 */
async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  if (!stored) return false // no password set (a child account)
  const [salt, hash] = stored.split(':')
  const a = Buffer.from(hash ?? '', 'hex')
  if (!salt || !a.length) return false
  const b = await scryptAsync(pw, Buffer.from(salt, 'hex'), 64)
  return a.length === b.length && timingSafeEqual(a, b)
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

/** A child account: not an admin and not allowed TV-MA. It signs in by name alone, no password. */
export const isChild = (isAdmin: boolean | number, allowed: Allowed) => !isAdmin && allowed !== null && !allowed.includes('TV-MA')

export function createUser(name: string, pw: string, isAdmin: boolean, allowed: Allowed = null): User {
  if (!/^[\w.-]{2,32}$/.test(name)) throw Object.assign(new Error('Username must be 2-32 chars (letters, digits, _ . -)'), { statusCode: 400 })
  const noPw = !pw && isChild(isAdmin, allowed)
  if (!noPw && pw.length < 8) throw Object.assign(new Error('Password must be at least 8 characters (only kids can go without one)'), { statusCode: 400 })
  if (db.prepare('SELECT 1 FROM users WHERE name = ?').get(name)) throw Object.assign(new Error('That username is taken'), { statusCode: 409 })
  const r = db.prepare('INSERT INTO users (name, pass_hash, is_admin, created_at, allowed_ratings) VALUES (?,?,?,?,?)')
    .run(name, noPw ? '' : hashPassword(pw), isAdmin ? 1 : 0, now(), allowed ? JSON.stringify(allowed) : null)
  return { id: Number(r.lastInsertRowid), name, is_admin: isAdmin ? 1 : 0, allowed }
}

/** A family device stays signed in for months; each use pushes the expiry out again (see userFor). */
export const SESSION_DAYS = 180

export function newSession(userId: number): string {
  const token = randomBytes(32).toString('hex')
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha(token), userId, now() + SESSION_DAYS * 86400)
  return token
}

// ---- sign-in attempts ------------------------------------------------------------------------------------
// Failed sign-ins are counted per name and per address, in memory, over a ten-minute window. Without a limit anything that
// reaches the port (the LAN, the tailnet, PUBLIC_URL) could guess a password for as long as it liked. A name gets a
// family's worth of typos before it waits; an address gets more, since a shared TV signs several people in.
const LOGIN_WINDOW_MS = 600_000
const NAME_TRIES = 10
const ADDR_TRIES = 30
const loginTries = new Map<string, number[]>()
function recentTries(key: string): number {
  const since = Date.now() - LOGIN_WINDOW_MS
  const list = loginTries.get(key)?.filter((t) => t > since)
  if (!list?.length) { loginTries.delete(key); return 0 }
  loginTries.set(key, list)
  return list.length
}
function noteTry(key: string) {
  const list = loginTries.get(key) ?? []
  list.push(Date.now())
  loginTries.delete(key); loginTries.set(key, list) // the oldest-touched keys go first when the map is full
  if (loginTries.size > 5000) loginTries.delete(loginTries.keys().next().value!)
}
/** Forget the counted attempts (tests). */
export function resetLoginLimits() { loginTries.clear() }

/**
 * What a sign-in came to. `pin`: the account is a child's that has a PIN, and the PIN was missing or wrong. `locked`: too
 * many wrong tries from this name or this address just now.
 */
export type LoginResult = { token: string; userId: number } | { refused: 'wrong' | 'pin' | 'locked' }

export async function login(name: string, pw: string, addr = ''): Promise<LoginResult> {
  const nameKey = 'n:' + name.toLowerCase(), addrKey = addr ? 'a:' + addr : ''
  // Refused before any hashing, so a flood of guesses costs the box nothing.
  if (recentTries(nameKey) >= NAME_TRIES || (addrKey && recentTries(addrKey) >= ADDR_TRIES)) return { refused: 'locked' }
  // Counted now and taken back on success: counted only after the (asynchronous) check, a burst sent all at once would
  // every one of it get past the limit before the first answer came back.
  noteTry(nameKey); if (addrKey) noteTry(addrKey)
  const ok = (id: number): LoginResult => {
    loginTries.delete(nameKey)
    if (addrKey) { loginTries.get(addrKey)?.pop(); recentTries(addrKey) }
    return { token: newSession(id), userId: id }
  }
  const row = db.prepare('SELECT * FROM users WHERE name = ?').get(name) as any
  if (!row) return { refused: 'wrong' }
  if (!isChild(row.is_admin, parseAllowed(row.allowed_ratings))) return await verifyPassword(pw, row.pass_hash) ? ok(row.id) : { refused: 'wrong' }
  // A child signs in by name alone -- unless a grown-up gave the profile a PIN. That PIN guards switching to it on a shared
  // device, and it used to be skipped here: signing in with the child's name and nothing else gave a session without it.
  // The PIN goes in the password box; the child's own password, where one was set, still works too.
  if (!row.pin_hash) return ok(row.id)
  const typed = pw.trim()
  if (!typed) { loginTries.get(nameKey)?.pop(); if (addrKey) loginTries.get(addrKey)?.pop(); return { refused: 'pin' } } // nothing typed yet: not a guess
  if (/^\d{4,8}$/.test(typed)) {
    const p = await pinOk(row.id, typed)
    if (p === 'locked') return { refused: 'locked' }
    if (p) return ok(row.id)
  }
  if (row.pass_hash && await verifyPassword(pw, row.pass_hash)) return ok(row.id)
  return { refused: 'pin' }
}

/** A session token that is still good, for "switch profile" on a shared device. Returns the user's id. */
export function sessionUser(token: string): number | null {
  if (!/^[a-f0-9]{64}$/.test(token)) return null
  const r = db.prepare('SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?').get(sha(token), now()) as any
  return r ? r.user_id : null
}

// ---- profile PINs: guard "switch profile" on a shared device (a password or sign-in link still works anywhere) ----
export const hasPin = (userId: number) => !!(db.prepare('SELECT pin_hash FROM users WHERE id = ?').get(userId) as any)?.pin_hash
export function setPin(userId: number, pin: string | null) {
  if (pin !== null && !/^\d{4,8}$/.test(pin)) throw Object.assign(new Error('A PIN is 4 to 8 digits'), { statusCode: 400 })
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(pin === null ? null : hashPassword(pin), userId)
}
const PIN_WINDOW_MS = 600_000
const PIN_TRIES = 5
/** True when there is no PIN, or this one is right. Five wrong tries in ten minutes locks the profile for the rest of that
 *  window, and the record of them is on disk: a restart must not hand somebody a fresh five tries. */
export async function pinOk(userId: number, pin: string | undefined): Promise<boolean | 'locked'> {
  const row = db.prepare('SELECT pin_hash FROM users WHERE id = ?').get(userId) as any
  if (!row?.pin_hash) return true
  const since = Date.now() - PIN_WINDOW_MS
  db.prepare('DELETE FROM pin_fails WHERE at <= ?').run(since) // old tries go as they are read, so the table stays small
  const recent = (db.prepare('SELECT COUNT(*) AS n FROM pin_fails WHERE user_id = ? AND at > ?').get(userId, since) as any).n as number
  if (recent >= PIN_TRIES) return 'locked'
  // The try is written down before the check and taken back if it was right: the check is asynchronous, and five guesses
  // sent at once must not all be let through by the count read above.
  db.prepare('INSERT INTO pin_fails VALUES (?,?)').run(userId, Date.now())
  if (typeof pin === 'string' && /^\d{4,8}$/.test(pin) && await verifyPassword(pin, row.pin_hash)) {
    db.prepare('DELETE FROM pin_fails WHERE user_id = ?').run(userId)
    return true
  }
  return false
}

// ---- one-time sign-in links ---------------------------------------------------------------------------

/** The admin gives this to a family member (a link or QR code); opening it signs that device in as them. Valid 7 days, once. */
export function createInvite(userId: number): string {
  const token = randomBytes(24).toString('hex')
  db.prepare('DELETE FROM invites WHERE expires_at < ?').run(now())
  db.prepare('INSERT INTO invites VALUES (?,?,?)').run(sha(token), userId, now() + 7 * 86400)
  return token
}
/** Consume an invite and sign the device in. Null when the link is unknown, used or expired. */
export function redeemInvite(token: string): { session: string; userId: number } | null {
  if (!/^[a-f0-9]{48}$/.test(token)) return null
  const r = db.prepare('SELECT user_id FROM invites WHERE token_hash = ? AND expires_at > ?').get(sha(token), now()) as any
  if (!r) return null
  db.prepare('DELETE FROM invites WHERE token_hash = ?').run(sha(token))
  return { session: newSession(r.user_id), userId: r.user_id }
}

// ---- cookie-free stream links (casting, TVs) ----------------------------------------------------------
// A TV fetches the video itself and has no cookie, so it gets a signed link whose token sits in the path
// (the HLS playlist's relative segment URLs keep it). Valid 12 hours. The signing key is kept in the settings table rather
// than made up at start-up: a restart (which is what an update does) used to invalidate every link a page or a device was
// already holding, and the only way back from that was force-closing the app.
const tvSecret = ((): Buffer => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('tv_secret') as { value: string } | undefined
  if (row?.value && /^[a-f0-9]{64}$/.test(row.value)) return Buffer.from(row.value, 'hex')
  const s = randomBytes(32)
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('tv_secret', s.toString('hex'))
  return s
})()
export function tvToken(userId: number): string {
  const exp = now() + 12 * 3600
  return `${userId}.${exp}.${createHmac('sha256', tvSecret).update(`${userId}.${exp}`).digest('hex').slice(0, 32)}`
}
export function userForTvToken(token: string): User | null {
  const m = /^(\d+)\.(\d+)\.([a-f0-9]{32})$/.exec(token)
  if (!m || Number(m[2]) < now()) return null
  const want = createHmac('sha256', tvSecret).update(`${m[1]}.${m[2]}`).digest('hex').slice(0, 32)
  if (!timingSafeEqual(Buffer.from(want), Buffer.from(m[3]))) return null
  const r = db.prepare('SELECT id, name, is_admin, allowed_ratings, avatar, prefs FROM users WHERE id = ?').get(Number(m[1])) as any
  return r ? { id: r.id, name: r.name, is_admin: r.is_admin, allowed: parseAllowed(r.allowed_ratings), avatar: r.avatar ?? null, prefs: parsePrefs(r.prefs) } : null
}

export const userCount = () => (db.prepare('SELECT COUNT(*) c FROM users').get() as any).c as number

function cookieToken(req: FastifyRequest): string | null {
  const m = /(?:^|;\s*)flix_session=([a-f0-9]+)/.exec(req.headers.cookie ?? '')
  return m ? m[1] : null
}

export function userFor(req: FastifyRequest): User | null {
  const t = cookieToken(req)
  if (!t) return null
  const r = db.prepare(`SELECT u.id, u.name, u.is_admin, u.allowed_ratings, u.avatar, u.prefs, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?`).get(sha(t), now()) as any
  // Sliding expiry: a device in regular use never gets signed out. Written at most about once a day.
  if (r && r.expires_at < now() + (SESSION_DAYS - 1) * 86400) db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(now() + SESSION_DAYS * 86400, sha(t))
  return r ? { id: r.id, name: r.name, is_admin: r.is_admin, allowed: parseAllowed(r.allowed_ratings), avatar: r.avatar ?? null, prefs: parsePrefs(r.prefs) } : null
}

export function logout(req: FastifyRequest) {
  const t = cookieToken(req)
  if (t) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(t))
}

export function setSessionCookie(reply: FastifyReply, token: string | null) {
  const base = 'flix_session=' + (token ?? '') + '; Path=/; HttpOnly; SameSite=Strict'
  reply.header('set-cookie', token ? `${base}; Max-Age=${SESSION_DAYS * 86400}` : `${base}; Max-Age=0`)
}

declare module 'fastify' { interface FastifyRequest { user?: User } }

/** True for a connection from this machine itself: where our own ffmpeg reads from (rawUrl is 127.0.0.1). */
export function fromLoopback(req: FastifyRequest): boolean {
  // The socket's own address, never a forwarded header: a proxy in front of Flix could be told anything.
  const a = String(req.socket?.remoteAddress ?? '')
  return a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.')
}

/** Fastify preHandler: require login (or the internal key, for our own ffmpeg). */
export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  const u = userFor(req)
  if (u) { req.user = u; return }
  // The key passes the sign-in and rating checks, so it is only taken from this machine: a key read from a log, or a /raw
  // address copied out of one, is no use to anyone elsewhere.
  if ((req.query as any)?.k === config.internalKey && fromLoopback(req)) return
  reply.code(401).send({ error: 'Not logged in' })
}
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  await requireUser(req, reply)
  if (!reply.sent && !req.user?.is_admin) reply.code(403).send({ error: 'Admin only' })
}

/** False for an account made without one (a child). */
export const hasPassword = (id: number) => !!(db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(id) as any)?.pass_hash

/** Is this the right password for this account? */
export async function checkPassword(id: number, password: string): Promise<boolean> {
  const r = db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(id) as any
  return !!r && verifyPassword(String(password), r.pass_hash)
}

/** Change the name shown for this account. Names identify profiles, so they must be free. */
export function renameUser(id: number, name: string): User {
  const n = checkName(id, name)
  db.prepare('UPDATE users SET name = ? WHERE id = ?').run(n, id)
  return renameBack(id)
}
/** The name as it would be saved, or an error saying why it can't be. Writes nothing (see PATCH /api/me). */
export function checkName(id: number, name: string): string {
  const n = String(name).trim()
  if (!/^[\w .-]{2,32}$/.test(n)) throw Object.assign(new Error('A name is 2 to 32 letters, numbers, dots, dashes or spaces'), { statusCode: 400 })
  if (db.prepare('SELECT 1 FROM users WHERE lower(name) = lower(?) AND id <> ?').get(n, id)) throw Object.assign(new Error('That name is already taken'), { statusCode: 400 })
  return n
}
function renameBack(id: number): User {
  const r = db.prepare('SELECT id, name, is_admin, allowed_ratings, avatar, prefs FROM users WHERE id = ?').get(id) as any
  return { id: r.id, name: r.name, is_admin: r.is_admin, allowed: parseAllowed(r.allowed_ratings), avatar: r.avatar ?? null, prefs: parsePrefs(r.prefs) }
}

/** Change some of this account's own preferences (see Prefs); anything not on the list is refused, the rest kept. */
export function setPrefs(id: number, changes: Record<string, unknown>): User {
  checkPrefs(changes)
  const cur = parsePrefs((db.prepare('SELECT prefs FROM users WHERE id = ?').get(id) as any)?.prefs)
  for (const [k, v] of Object.entries(changes ?? {})) cur[k] = v as string
  db.prepare('UPDATE users SET prefs = ? WHERE id = ?').run(JSON.stringify(cur), id)
  return renameBack(id)
}

/** Throws unless every change is a preference that can be saved. Writes nothing. */
export function checkPrefs(changes: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(changes ?? {})) if (!prefOk(k, v)) throw Object.assign(new Error('Not a setting that can be saved'), { statusCode: 400 })
}

/** The picture as it would be saved (null for none), or an error. Writes nothing. */
export function checkAvatar(avatar: string | null): string | null {
  const a = avatar === null || avatar === '' ? null : String(avatar)
  if (a !== null && !(AVATAR_IDS as readonly string[]).includes(a)) throw Object.assign(new Error('No such picture'), { statusCode: 400 })
  return a
}

/** Put one of the little creatures on this account, or none (null) for their initial. */
export function setAvatar(id: number, avatar: string | null): User {
  const a = checkAvatar(avatar)
  db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(a, id)
  return renameBack(id)
}

/** Throws unless `current` proves this account and `next` is a password that can be set. Writes nothing. */
export async function checkOwnPassword(id: number, current: string, next: string): Promise<void> {
  if (hasPassword(id) && !await checkPassword(id, current)) throw Object.assign(new Error('That is not your current password'), { statusCode: 400 })
  if (String(next).length < 8) throw Object.assign(new Error('Password must be at least 8 characters'), { statusCode: 400 })
}
/** Set a password already checked (checkOwnPassword). Other devices are signed out. */
export function writeOwnPassword(id: number, next: string): void {
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(String(next)), id)
  db.prepare('UPDATE sessions SET expires_at = 0 WHERE user_id = ?').run(id)
}
/** Change this account's own password, having proved the current one. Other devices are signed out. */
export async function setOwnPassword(id: number, current: string, next: string): Promise<void> {
  await checkOwnPassword(id, current, next)
  writeOwnPassword(id, next)
}
