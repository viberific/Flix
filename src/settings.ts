import { db } from './db.ts'
import { config } from './config.ts'
import { resetEncoder } from './encode.ts'
import { catalogChanged } from './seasons.ts'

/** Values from the environment, kept so clearing a saved setting falls back to them. */
const envBtnKey = config.btn.apiKey
const envQb = { ...config.qb }
const envTmdbKey = config.tmdb.apiKey
const envOmdbKey = config.omdb.apiKey
const envOpenSubtitlesKey = config.subs.openSubtitlesKey
const envTranscodeProfile = config.transcode.profile
const envTranscodeHardware = config.transcode.hardware
const envTranscodeMode = config.transcode.mode
const envTvmazeUrl = config.art.tvmazeUrl
const envPace = { ...config.pace }

const get = (k: string) => (db.prepare('SELECT value FROM settings WHERE key = ?').get(k) as { value: string } | undefined)?.value
const put = (k: string, v: string) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v)

/** Settings saved in the admin page override the matching environment variables. */
export function loadSettings() {
  config.btn.apiKey = get('btn_api_key') || envBtnKey
  config.tmdb.apiKey = get('tmdb_api_key') || envTmdbKey
  config.omdb.apiKey = get('omdb_api_key') || envOmdbKey
  config.subs.openSubtitlesKey = get('opensubtitles_api_key') || envOpenSubtitlesKey
  config.qb.url = get('qb_url') ?? envQb.url
  config.qb.user = get('qb_user') ?? envQb.user
  config.qb.pass = get('qb_pass') ?? envQb.pass
  config.transcode.profile = (get('transcode_profile') as Profile) || envTranscodeProfile
  config.transcode.hardware = resolveHardware(get('transcode_hardware'), envTranscodeHardware)
  // Saved from the Settings page; without reading it back here a restart quietly went back to TRANSCODE_MODE.
  const mode = get('transcode_mode')
  config.transcode.mode = mode === 'off' || mode === 'auto' ? mode : envTranscodeMode
  config.pace.enabled = get('pace_enabled') !== 'off'
  config.pace.capKbps = Number(get('pace_cap_kbps')) > 0 ? Number(get('pace_cap_kbps')) : envPace.capKbps
  // TVmaze needs no key; only the address it is asked at is worth saving, and blank goes back to the default.
  config.art.tvmazeUrl = get('tvmaze_url') ?? envTvmazeUrl
}

/** Slow the downloads while something plays: on or off, and how fast they may still go (kilobytes a second). Bad numbers are ignored. */
export function setPace(v: { enabled?: boolean; capKbps?: number }) {
  if (typeof v.enabled === 'boolean') put('pace_enabled', v.enabled ? 'on' : 'off')
  if (v.capKbps !== undefined && Number.isFinite(v.capKbps) && v.capKbps >= 100 && v.capKbps <= 1_000_000) put('pace_cap_kbps', String(Math.round(v.capKbps)))
  loadSettings()
}

export function paceStatus() {
  return { enabled: config.pace.enabled, capKbps: config.pace.capKbps }
}

export function setBtnApiKey(key: string) {
  if (key) put('btn_api_key', key)
  else db.prepare('DELETE FROM settings WHERE key = ?').run('btn_api_key')
  loadSettings()
}

/** What the admin page may know about the key: whether it is set, where from, and the last 4 characters. Never the key itself. */
export function btnKeyStatus() {
  const saved = get('btn_api_key')
  const key = config.btn.apiKey
  return { configured: !!key, source: saved ? 'settings' : key ? 'environment' : null, hint: key ? key.slice(-4) : null }
}

export function setTmdbApiKey(key: string) {
  if (key) put('tmdb_api_key', key)
  else db.prepare('DELETE FROM settings WHERE key = ?').run('tmdb_api_key')
  loadSettings()
}

/** Same shape as btnKeyStatus: set or not, where from, last 4 characters, never the key. */
export function tmdbKeyStatus() {
  const saved = get('tmdb_api_key')
  const key = config.tmdb.apiKey
  return { configured: !!key, source: saved ? 'settings' : key ? 'environment' : null, hint: key ? key.slice(-4) : null }
}

export function setOmdbApiKey(key: string) {
  if (key) put('omdb_api_key', key)
  else db.prepare('DELETE FROM settings WHERE key = ?').run('omdb_api_key')
  loadSettings()
}

export function omdbKeyStatus() {
  const saved = get('omdb_api_key')
  const key = config.omdb.apiKey
  return { configured: !!key, source: saved ? 'settings' : key ? 'environment' : null, hint: key ? key.slice(-4) : null }
}

export function setOpenSubtitlesApiKey(key: string) {
  if (key) put('opensubtitles_api_key', key)
  else db.prepare('DELETE FROM settings WHERE key = ?').run('opensubtitles_api_key')
  loadSettings()
}

export function openSubtitlesKeyStatus() {
  const saved = get('opensubtitles_api_key')
  const key = config.subs.openSubtitlesKey
  return { configured: !!key, source: saved ? 'settings' : key ? 'environment' : null, hint: key ? key.slice(-4) : null }
}

/** Save the qBittorrent connection. A blank password keeps the current one. */
export function setQb(v: { url: string; user: string; password?: string }) {
  put('qb_url', v.url.replace(/\/$/, ''))
  put('qb_user', v.user)
  put('qb_pass', v.password || config.qb.pass)
  loadSettings()
}

/** Forget the saved qBittorrent connection and go back to QB_URL / QB_USER / QB_PASS. */
export function clearQb() {
  db.prepare(`DELETE FROM settings WHERE key IN ('qb_url','qb_user','qb_pass')`).run()
  loadSettings()
}

/** Where TVmaze is asked. It needs no key at all, so this is the whole of what can be set about it; blank goes back to the default. */
export function setTvmazeUrl(raw: string) {
  const url = String(raw).trim().replace(/\/$/, '')
  if (!url) {
    db.prepare('DELETE FROM settings WHERE key = ?').run('tvmaze_url')
    loadSettings()
    return
  }
  if (url.length > 300) throw Object.assign(new Error('That is too long for a base URL'), { statusCode: 400 })
  let parsed: URL
  try { parsed = new URL(url) } catch { throw Object.assign(new Error('That does not look like a web address'), { statusCode: 400 }) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw Object.assign(new Error('The base URL must start with http:// or https://'), { statusCode: 400 })
  put('tvmaze_url', url)
  loadSettings()
}

/** Like btnKeyStatus: the password is never reported, only whether one is set. */
export function qbStatus() {
  return { url: config.qb.url, user: config.qb.user, passwordSet: !!config.qb.pass, source: get('qb_url') !== undefined ? 'settings' : 'environment' }
}
loadSettings()

const PROFILES = ['economy', 'balanced', 'best'] as const
export type Profile = (typeof PROFILES)[number]

/** Save the encoder quality. Anything unrecognised keeps the default (balanced) rather than being stored. */
export function setTranscodeProfile(profile: string) {
  const p = String(profile).toLowerCase()
  put('transcode_profile', (PROFILES as readonly string[]).includes(p) ? p : 'balanced')
  loadSettings()
}

/**
 * Whether the GPU's encoder may be used. A saved answer wins, then TRANSCODE_HARDWARE, and with neither it is on:
 * hardware is a hope, not a promise -- an encoder that will not open a session is never chosen, so "on" costs nothing
 * on a box without one and every conversion falls back to libx264 by itself.
 */
export function resolveHardware(saved: string | undefined, fromEnv: boolean) {
  return (saved ?? (fromEnv ? 'on' : 'off')) !== 'off'
}

/** Never re-encode the picture ('off'), or convert when a file needs it ('auto'). */
export function setTranscodeMode(mode: string) {
  const want = String(mode).toLowerCase() === 'off' ? 'off' : 'auto'
  const was = config.transcode.mode
  put('transcode_mode', want)
  loadSettings()
  // What is listed depends on it (a season only HEVC carries is not, in copy-only mode), and the listings are cached on
  // the catalog version: without this they kept the old answer until each show happened to change.
  if (config.transcode.mode !== was) catalogChanged()
}

/** Whether the picture may never be re-encoded: then a release that needs it is never downloaded either. */
export const copyOnly = () => config.transcode.mode === 'off'

/** Whether the GPU's encoder may be used when the container can see one. Applies at once: the next conversion decides
 *  again, so the Settings switch does not need a restart. */
export function setTranscodeHardware(on: boolean) {
  put('transcode_hardware', on ? 'on' : 'off')
  loadSettings()
  resetEncoder()
}

/** What the Settings page shows: the saved profile, whether hardware is allowed, and both origins. */
export function transcodeStatus() {
  return {
    profile: config.transcode.profile,
    source: get('transcode_profile') ? 'settings' : 'environment',
    hardwareAllowed: config.transcode.hardware,
    hardwareSource: get('transcode_hardware') ? 'settings' : 'environment',
    maxJobs: config.transcode.maxJobs,
    mode: config.transcode.mode,
    modeSource: get('transcode_mode') ? 'settings' : 'environment',
  }
}
