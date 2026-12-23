import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { config } from './config.ts'

mkdirSync(config.dataDir, { recursive: true })
export const db = new DatabaseSync(process.env.DB_PATH ?? join(config.dataDir, 'flix.db'))
// synchronous = NORMAL: in WAL mode that is still safe against a crash (a power cut can lose the last few commits, never
// corrupt the file), and it stops every progress report and session touch from forcing a flush of the disk the video is
// being read from. FULL flushed on every commit.
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;')

/**
 * Prepared statements are kept and reused. Most of Flix asks for its statement where it uses it, so one Home screen had SQLite
 * parse and plan the same few statements about 300 times over. Every use here runs to the end in one call (all, get, run), so
 * one statement is never in use twice at once. The least recently used go first: a search writes its ids into the SQL.
 */
const STATEMENTS = 400
const statements = new Map<string, ReturnType<typeof db.prepare>>()
const prepare = db.prepare.bind(db)
db.prepare = (sql: string) => {
  let s = statements.get(sql)
  if (s) statements.delete(sql)
  else { s = prepare(sql); if (statements.size >= STATEMENTS) statements.delete(statements.keys().next().value!) }
  statements.set(sql, s)
  return s
}
const changes = prepare('SELECT total_changes() AS n')
/**
 * A number that moves whenever any row is written, by anything (this is the only connection to the database). An answer worked
 * out from the database alone is good for as long as it stays the same, which is what lets one request, or two that come
 * together, work something out once without anyone having to remember to say it changed.
 */
export const dbStamp = (): number => (changes.get() as { n: number }).n

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
-- Admin-editable settings (e.g. the BTN API key). Values are secrets: NEVER send them to clients.
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
-- Catalog of BTN torrents we have seen. torrent_link contains the user's passkey: NEVER send to clients.
CREATE TABLE IF NOT EXISTS releases (
  torrent_id INTEGER PRIMARY KEY,
  group_id INTEGER, series_id INTEGER, series TEXT NOT NULL,
  series_poster TEXT, series_banner TEXT, tvdb_id INTEGER, imdb_id TEXT,
  group_name TEXT NOT NULL, release_name TEXT,
  season INTEGER, episode INTEGER, label TEXT, is_pack INTEGER NOT NULL DEFAULT 0,
  resolution TEXT, codec TEXT, container TEXT, source TEXT, origin TEXT,
  size INTEGER, seeders INTEGER, time INTEGER, info_hash TEXT NOT NULL, torrent_link TEXT,
  genres TEXT, youtube_trailer TEXT, fetched_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS releases_series ON releases(series_id, season, episode);
-- Carries time as well, so "the newest upload per show" is answered from the index alone. Without it that statement
-- fetched the time column from the table once per release row -- 195k of them, 4 KB each, ~490 MB per run -- which the
-- network crawler asked for every two seconds (fixed 0.3.130).
CREATE INDEX IF NOT EXISTS releases_series_time ON releases(series_id, time);
CREATE TABLE IF NOT EXISTS series_sync (series_id INTEGER PRIMARY KEY, synced_at INTEGER NOT NULL);
-- One row per torrent we have (had) in the engine.
CREATE TABLE IF NOT EXISTS downloads (
  torrent_id INTEGER PRIMARY KEY REFERENCES releases(torrent_id),
  info_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',      -- active | removed
  added_at INTEGER NOT NULL,
  removed_at INTEGER,
  remove_reason TEXT
);
-- Who still needs this file. A torrent is only deleted when nobody has an unwatched interest.
CREATE TABLE IF NOT EXISTS interests (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  torrent_id INTEGER NOT NULL REFERENCES releases(torrent_id),
  file_index INTEGER NOT NULL,
  file_name TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  position REAL NOT NULL DEFAULT 0,
  duration REAL NOT NULL DEFAULT 0,
  watched_at INTEGER,
  released_at INTEGER,                       -- user said "I don't need this"
  PRIMARY KEY (user_id, torrent_id, file_index)
);
-- One-time sign-in links the admin hands out, so a family member never has to type a password on a new device.
CREATE TABLE IF NOT EXISTS invites (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS my_list (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, series_id INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (user_id, series_id)
);
`)
db.exec(`
-- Titles, summaries and stills per episode (TMDB, or TVmaze when there is no TMDB key).
CREATE TABLE IF NOT EXISTS episode_info (
  series_id INTEGER NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL,
  name TEXT, overview TEXT, still TEXT, runtime INTEGER, PRIMARY KEY (series_id, season, episode)
);
CREATE TABLE IF NOT EXISTS episode_info_sync (series_id INTEGER PRIMARY KEY, fetched_at INTEGER NOT NULL);
-- "Did you know" facts for the first-download screen, read from the show's Wikipedia article (src/facts.ts). Kept so it is read once.
CREATE TABLE IF NOT EXISTS show_facts (series_id INTEGER PRIMARY KEY, json TEXT NOT NULL, fetched_at INTEGER NOT NULL);
-- "Something's wrong" taps and automatic playback failures, for the admin.
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, torrent_id INTEGER, series_id INTEGER, label TEXT,
  kind TEXT NOT NULL, message TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER
);
-- Shows the admin deleted on purpose (Delete show). Deleting the downloads left the releases behind, and every screen is
-- built from releases, so the show came straight back on the next sync. A row here keeps it off every list until something
-- new turns up in it; pos and max_time are what the catalog held when it was hidden, which is what "new" is measured
-- against (see hidden.ts and finished.ts). The watch history is deliberately NOT touched: it is what says where to resume.
CREATE TABLE IF NOT EXISTS hidden_series (
  series_id INTEGER PRIMARY KEY,
  hidden_at INTEGER NOT NULL,
  hidden_by INTEGER,
  pos INTEGER NOT NULL DEFAULT 0,        -- season * 10000 + episode of the latest thing it had
  max_time INTEGER NOT NULL DEFAULT 0    -- newest release upload time it had
);
`)
try { db.exec('ALTER TABLE users ADD COLUMN pin_hash TEXT') } catch { /* already present */ }
// Wrong guesses at a profile's PIN, pruned as they go out of date. On disk rather than in memory, so restarting the app
// does not hand somebody a fresh five tries at a profile they were locked out of.
db.exec('CREATE TABLE IF NOT EXISTS pin_fails (user_id INTEGER NOT NULL, at INTEGER NOT NULL)')
// The little creature a person picks for themselves. Null means "no picture": the app shows their initial.
try { db.exec('ALTER TABLE users ADD COLUMN avatar TEXT') } catch { /* already present */ }
// A person's own settings that follow them between devices, per kind of screen (auth.ts Prefs), as JSON.
try { db.exec('ALTER TABLE users ADD COLUMN prefs TEXT') } catch { /* already present */ }
try { db.exec('ALTER TABLE my_list ADD COLUMN seen_at INTEGER') } catch { /* already present */ }
try { db.exec('ALTER TABLE releases ADD COLUMN youtube_trailer TEXT') } catch { /* already present */ }
// How many peers were downloading it when BTN last reported (the home screen's Queue leads with the most wanted).
try { db.exec('ALTER TABLE releases ADD COLUMN leechers INTEGER') } catch { /* already present */ }
// Last episode a multi-episode file covers (S01E01E02 -> 2); null for everything else.
try { db.exec('ALTER TABLE releases ADD COLUMN episode_end INTEGER') } catch { /* already present */ }
// When BTN stopped serving this release's .torrent (a listing cached months ago whose torrent was since deleted):
// the row stays for its name and size, but it is never picked again. Marked by playback, never by a cache refresh.
try { db.exec('ALTER TABLE releases ADD COLUMN dead_at INTEGER') } catch { /* already present */ }
// The videos inside a season pack, read from its .torrent, so a pack lists as individual episodes before anything is downloaded.
db.exec(`CREATE TABLE IF NOT EXISTS pack_files (
  torrent_id INTEGER NOT NULL, idx INTEGER NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL,
  season INTEGER, episode INTEGER, episode_end INTEGER, PRIMARY KEY (torrent_id, idx)
);
CREATE TABLE IF NOT EXISTS pack_listed (torrent_id INTEGER PRIMARY KEY, listed_at INTEGER NOT NULL);
-- Watched episodes taken out of a season pack that is otherwise still on disk (packtrim.ts): the file is gone, the rest of the pack stays.
CREATE TABLE IF NOT EXISTS pack_trimmed (torrent_id INTEGER NOT NULL, file_index INTEGER NOT NULL, trimmed_at INTEGER NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (torrent_id, file_index));
-- Who holds, watched or is playing a download is asked by torrent, several times for each one, every minute (retention.ts);
-- the table's own key starts with the viewer, so each of those read every row of it.
CREATE INDEX IF NOT EXISTS interests_torrent ON interests(torrent_id, file_index);
-- "Which release is this torrent in the engine?" (folder.ts, each sweep).
CREATE INDEX IF NOT EXISTS releases_hash ON releases(info_hash COLLATE NOCASE);
-- The most-wanted shows (peersByShow in server.ts), answered from the index alone rather than from every release's row.
CREATE INDEX IF NOT EXISTS releases_wanted ON releases(series_id, leechers, seeders, fetched_at) WHERE leechers > 0 AND dead_at IS NULL;`)

// What the home screen and the library rules know about each show (TMDB/TVmaze): service, premiere, popularity, spoken language, episodes per season.
db.exec(`CREATE TABLE IF NOT EXISTS series_net (
  series_id INTEGER PRIMARY KEY, tmdb_id INTEGER, streamer TEXT, network TEXT, first_air TEXT, popularity REAL, notable INTEGER NOT NULL DEFAULT 0, fetched_at INTEGER NOT NULL
)`)
try { db.exec('ALTER TABLE series_net ADD COLUMN lang TEXT') } catch { /* already present */ }
try { db.exec('ALTER TABLE series_net ADD COLUMN season_counts TEXT') } catch { /* already present */ }
try { db.exec('ALTER TABLE series_net ADD COLUMN ver INTEGER NOT NULL DEFAULT 0') } catch { /* already present */ }

// Where a download came from: 'flix' (someone pressed play), 'auto' (started ahead of time) or 'adopted' (already in the Downloads folder, outside Flix).
try { db.exec(`ALTER TABLE downloads ADD COLUMN origin TEXT NOT NULL DEFAULT 'flix'`) } catch { /* already present */ }
// 1 = started ahead of time for this person, not yet opened by them; lapses after a week (AUTO_EXPIRE_DAYS) instead of the usual 14 days.
try { db.exec('ALTER TABLE interests ADD COLUMN auto INTEGER NOT NULL DEFAULT 0') } catch { /* already present */ }

// When a finished, fully seeded season pack nobody else has touched is removed (see retention.ts); null = not leaving.
try { db.exec('ALTER TABLE downloads ADD COLUMN leaving_at INTEGER') } catch { /* already present */ }
// 1 = the admin asked for this one to go as soon as BTN's seeding rule is met, whoever has not watched it yet.
try { db.exec('ALTER TABLE downloads ADD COLUMN remove_when_seeded INTEGER NOT NULL DEFAULT 0') } catch { /* already present */ }

// Thumbs up (1) / thumbs down (-1) a person gave a show; it steers what the home screen offers them.
db.exec('CREATE TABLE IF NOT EXISTS votes (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, series_id INTEGER NOT NULL, vote INTEGER NOT NULL, voted_at INTEGER NOT NULL, PRIMARY KEY (user_id, series_id))')

// How much disk Flix's downloads take, sampled hourly, for the 12-month graph on the Torrents page.
db.exec('CREATE TABLE IF NOT EXISTS storage_samples (ts INTEGER PRIMARY KEY, bytes INTEGER NOT NULL)')

// Where the end credits begin, measured once per finished file with ffmpeg (see credits.ts). One row per torrent file,
// `at` NULL for a file that was looked at and had no credits to be sure of, so it is not looked at again for nothing.
db.exec(`CREATE TABLE IF NOT EXISTS credits_marker (
  torrent_id INTEGER NOT NULL, file_index INTEGER NOT NULL,
  at REAL, duration REAL, tries INTEGER NOT NULL DEFAULT 0, made_at INTEGER NOT NULL,
  PRIMARY KEY (torrent_id, file_index)
)`)

// How far a subtitle sits from the speech in the audio, measured once per subtitle (see subsync.ts). `subtitle_key` names which
// one it was (embedded:<index>, file:<name>, online:<lang>); the numbers are kept raw and whether to trust them is decided
// when they are read. `fit_version` is which fitter measured it, so a row left by an older one can be measured again without
// re-decoding a subtitle that a current fitter is already sure about (see FIT_VERSION in subsync.ts).
db.exec(`CREATE TABLE IF NOT EXISTS sub_sync (
  torrent_id INTEGER NOT NULL, file_index INTEGER NOT NULL, subtitle_key TEXT NOT NULL,
  offset_ms INTEGER NOT NULL, scale REAL NOT NULL, confidence REAL NOT NULL, cues INTEGER NOT NULL, measured_at INTEGER NOT NULL,
  PRIMARY KEY (torrent_id, file_index, subtitle_key)
)`)
try { db.exec('ALTER TABLE sub_sync ADD COLUMN fit_version INTEGER NOT NULL DEFAULT 1') } catch { /* already present */ }
// What the gate reads (see PEAK_MIN in subsync.ts): the top of the score curve, and what the same curve is worth 600 ms away
// from the answer. Stored rather than derived, because the ratio cannot be recovered from a difference of two scores that were
// never kept. Both default to 0, which no rule believes, so a row written before these columns is measured again.
try { db.exec('ALTER TABLE sub_sync ADD COLUMN peak REAL NOT NULL DEFAULT 0') } catch { /* already present */ }
try { db.exec('ALTER TABLE sub_sync ADD COLUMN rival REAL NOT NULL DEFAULT 0') } catch { /* already present */ }

// A nudge somebody gave the subtitles themselves with the + and − in the player (see subsync.ts). It sits beside the
// measurement rather than inside it, so measuring a subtitle again never throws away a correction a person made by eye. The
// row only exists while the offset is not zero: no row means "whatever the measurement says".
db.exec(`CREATE TABLE IF NOT EXISTS sub_offset (
  torrent_id INTEGER NOT NULL, file_index INTEGER NOT NULL, subtitle_key TEXT NOT NULL,
  offset_ms INTEGER NOT NULL, set_at INTEGER NOT NULL,
  PRIMARY KEY (torrent_id, file_index, subtitle_key)
)`)

export const now = () => Math.floor(Date.now() / 1000)
