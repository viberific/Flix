# To fix

What is still open after the polish and playback work of 0.3.118–0.3.125 (2026-11-18). Most important first.

## Check on the real box

Everything below was tested with the test suite and placeholder shows in a headless browser, never with real episodes on
real devices.

- [ ] **5.1 on the TV app** (0.3.127): on the TV, an AC-3 / E-AC-3 episode should play through the app's own player:
      the log's `chose how to play` says mode `direct` with `can` including `ac3,eac3`, the TV or soundbar shows Dolby
      Digital / Dolby Digital Plus, it starts as fast as an anime episode, and seeking, pause, subtitles, resume and Up next
      all work as before. If the native player fails, the player falls back to the converted playlist by itself (look for
      `recover` with `why: "error"` and a `native:` message). Needs the new APK installed on the TV.
- [ ] **Cold 5.1 episodes** (0.3.127): a never-played AC-3/E-AC-3 episode should reach its first frame in about 15 s or
      less, with no stop-and-restart at 30 s. Look for `stuckwait` (the player waiting on a box that is still cutting
      instead of starting again), `read the subtitle out after the first pieces` (the subtitle held back while the opening
      is cut), and in the background `read the subtitle out ahead of the play`. An anime (AAC) episode must still say
      mode `direct` and start as fast as before.
- [ ] **Decode-error fallback** (0.3.124): a `PIPELINE_ERROR_DECODE` should now ask `/info?x=1` for a converted picture
      and carry on, instead of retrying the same file and showing "This episode stopped playing". Look for `recover`
      lines with `why: "decode"` in the log.
- [ ] **Slow first segments** (0.3.124): hls.js now waits 45 s for a segment's first byte instead of 10 s. There should be
      no more `fragLoadTimeOut … Timeout after 10000ms` errors.
- [ ] **Drift re-sync** (0.3.125): picture and sound 250 ms+ apart for 3 s are re-synced with a seek, at most once a
      minute. Look for `resync` lines, and check that a re-sync is not noticeable on screen.
- [ ] **Stuck controls** (0.3.123): the cross-fade (view transition) is skipped into, out of and between episodes. This was
      an informed guess at the "controls stick" reports, not confirmed by the log. If they still stick, get the log lines
      from that moment.
- [ ] **Previous / next episode pills** (0.3.122, remote fixed in 0.3.128): try them on a phone, a computer and the TV
      remote. On the remote: Up from the picture is play/pause, Up again is the next-episode pill, Left reaches previous,
      Up again goes to the top bar, Down comes back to play/pause.
- [ ] **Up next waits for the end of the file** (0.3.128): the box still comes up when the credits are thought to begin,
      but the 15-second countdown only starts with 15 seconds of file left. A show that keeps playing under its credits
      should play them out; Play now still moves on at once.

## Download screen, and the speed pass (2026-12-22, check on the real box)

- [ ] **An episode on the box never opens on the download screen**: three ways it still did are fixed. (1) The episode next to
      one Flix deleted after it was watched: deleting it breaks the piece of the torrent the two share, so the engine called
      the one left "98% downloaded". (2) "Try another copy", when the other copy was on the box. (3) A copy only just started
      being picked over a whole one. To check: in a season pack where an episode has been removed after watching, open the
      next one. It should show the Flix logo alone. A new episode must still get the download screen.
- [ ] **Watched packs leave again**: a season pack with episodes trimmed out of it read "still downloading" for ever, so no
      more of it was ever removed. Settings → Torrents may show several packs become removable at once; the seeding goal
      and people partway through still hold them, as before.
- [ ] **The GPU when two conversions start together**: the second one used to run on the CPU. Look for fewer
      `encode fell behind real time` and `player waited for a segment` lines.
- [ ] **The daily backup** is made on its own thread, as `flix-DATE.db.part` until it is whole. Settings → health should
      still name today's backup, and no `.part` file should be left behind.
- [ ] **First start after the update** takes a little longer once: three new indexes are built on the library.

## Single episodes first, and the full-disk notice (0.3.191, check on the real box)

- [ ] **Singles over packs**: a show whose season is on BTN both as a season pack and as every single episode should now
      play that season from the single episodes, fetching one episode at a time. A season pack already on the box keeps
      its season (nothing is fetched twice); a pack is still used when some single nobody seeds, or a 4K-only single, or
      (in copy-only mode) a single that would need converting, leaves a hole.
- [ ] **The newest season while it airs**: a season still arriving as single episodes (E01 onwards with no gap, short of
      its known length, and no pack yet) should now show on the show page with the episodes there are. Season 1 is
      still only listed once it is whole.
- [ ] **"Whoa there, tiger!" over the logo**: with the disk nearly full, play an episode of a season pack Flix already
      holds (or an episode trimmed after watching, or anything the engine stopped when the disk filled). The notice should
      come up over the Flix opening within a second or two, instead of the logo sitting there while nothing downloads.
      (2026-12-14: on a phone it did come up, but behind the fullscreen player, so it was only seen after going back. It
      is now added inside the fullscreen player. Check it on a phone held on its side.)
- [ ] **First-download screen wider than tall (TV, computer, phone on its side)**: the trailer's window, the bar and the
      title on the left, the facts over "Watch this while you wait" on the right; the logo's whole glow showing above them,
      the group centred and clear of the side buttons; the facts in whole lines ending in "…", never over "Wikipedia".

## Smoothness pass of 0.3.190 (check on the Sony Bravia and a phone)

Measured in a headless Chromium at 4x CPU throttle, never on the real devices: the opening costs the TV's main thread about
a fifth of what it did, and Home is laid out once per draw instead of once per row.

- [ ] **The opening**: the logo's flight in and the streaks should be at least as smooth as before, and the hand-over to the
      wait screen's logo (a slow start) must look the same: the small logo appears settled and breathing, with no second
      arrival, no ripples and no blur-in. The streaks now run as Web Animations (`startWarp` in player.js).
- [ ] **Home's billboard** no longer jumps up when the show's summary arrives; a show with a one-line summary still moves by
      one line.
- [ ] **The top bar** still turns solid once the page is scrolled a little, and clear again at the very top.
- [ ] **The Flix sound** is unchanged (its room echo is now made while the page is idle).

## Trailer card and TV trailers (check on the Sony Bravia)

- [ ] **The card opens smoothly**: holding OK on a home poster, the card should open out to 16:9 in one smooth movement
      (about half a second): the poster stays where it is and fades, the trailer's still slides out to its right, the
      posters beside it glide aside, and a card at the end of a row brings the row round with it rather than jumping
      after. Closing (Back, or the trailer ending) runs the same way back. Before this the TV did not animate the card at all:
      a focus rule's `transition` replaced the width transition, so it jumped open in one frame and the row jumped after it.
- [ ] **Trailers play**: the first hold on a show can take up to ~35 s while the box fetches it ("Loading trailer…"); a
      second hold plays from the box at once. Settings → Health says why if the box cannot get them (a "confirm you're not
      a bot" refusal from YouTube cannot be fixed from Flix). In the server log: `[trailer] yt-dlp downloaded <id> itself`
      means the new fallback (yt-dlp downloading and joining the file when YouTube offers no single MP4) did the work.

## TV fixes of 0.3.174 (check on the Sony Bravia)

- [ ] **Trailer on hold**: holding OK on a home-screen poster should show a bright ring round it at once, open the card
      to 16:9 when the hold completes (about 1.3 s), and fade the trailer in over it a moment later. The TV now plays the
      trailer as a plain video that the box fetches from YouTube with yt-dlp (`src/ytdirect.ts`), not in YouTube's player.
      In the log: `trailer` lines with `why: "direct-ok"` (it worked) or `why: "direct-fail"` with a `reason`; on the
      server side `[trailer] yt-dlp fetched` once after start, and `[trailer] yt-dlp <id>: exit ...` when YouTube refused.
      The very first hold after an update can fall back to YouTube's player while yt-dlp is still being fetched.
- [ ] **Ratings**: shows on the home screen get their stars first. When OMDb refuses (its daily limit), the log says
      `[ratings] OMDb refused (...): trying again at ...`, Settings shows when it will be asked again, and the stars from
      TMDB/TVmaze are filled in meanwhile.
- [ ] Right along a row never moves the screen up or down; the billboard (or a show's Play) highlighted shows the page
      from its very top; the logo is never highlighted.
- [ ] Seasons: the chosen season stays black on its white pill under the highlight; holding Right through many seasons
      slides smoothly with no pills running into each other.
- [ ] The account menu is the same glass as the PIN box (thicker on the TV, which draws no blur), above the top bar; the profile letter sits in the middle of its circle.
- [ ] Settings: the keyboard comes up only after OK on a field, not when the highlight passes over it.
- [ ] Search: keyboard on the left, results on the right; Right from the end of a row of keys goes into the results.

## Reading the log

Since 0.3.126 the log is verbose: Settings → Torrents → **Download the log** gets every file as one `.ndjson`.
Every player line carries `sid` (one page load) and `pid` (one opening of the player), so filter on a `pid` to read one
viewing start to end: `open` → `watch` → `info` → `attach` → `firstframe` → … → `close` (with `why`). Look for `fail`
(the error screen, with everything the player knew), `error`, `jserror`, `autoplay` / `autopause` (playback changing on
its own), `longtask` (the page frozen for over a second), `apierror` / `slowapi`, and on the server side `http` (failed,
refused and slow requests, with stack), `play` → `chose how to play` (codec and why), `ffmpeg exited with an error`
(with ffmpeg's own last lines) and `server` → `crashed`.

## From the box's log, not fixed yet

- [ ] **"player waited for a segment" (1,366)**: the box is often slow to cut the next piece of an episode. The player now
      waits instead of failing, but the slowness itself is untouched. Likely causes: conversions on the CPU and a box
      short of memory.
- [ ] **"could not read the keyframes" (467)** and **"could not copy an episode ahead of the play" (588)**: why the next
      episode is not prepared ahead of time. Not investigated.
- [ ] **Encoder job cap (~110 warnings)**: the box hitting its limit on how many conversions run at once.
- [ ] **"prebuild tick failed" (1,333)**: probably the `group` alias bug fixed in 0.3.97 (once a minute for about a day).
      0.3.125 logs the failing `step` and code line (`at`), so a new one can be traced.
- [ ] **"short of memory" (637)**: the box really had under 400 MB available. Flix only skips preparing the next
      episode then. The remedy is less else running on the box, or more RAM.

## UI

- [x] The warning banner's "(+1 more)" does not say what the other issue is: it now names them ("+2 more: …"), and on a
      phone the banner is the headline only (two lines at most).
- [x] A show page has no on-screen Back on desktop: it has one now (not on the TV, which has its remote's Back).
- [x] Discover's "Show more": each genre row has a "See all 169" (an end card on the TV) that opens the genre's own page,
      which says "Showing 60 of 169", loads the next 60 as you scroll (or press Down on the TV) and keeps the button as a
      fallback.
- [x] The Downloads empty state says "tap **Download**", and there is no button by that name: it shows the icon itself.
- [x] Up next against the centred phone controls: checked, and it did overlap. Upright, the card with its still covered
      the play/skip buttons; in both directions it sat on the "Next episode" pill. On a narrow phone the card now drops its
      still and synopsis (as on a short screen) and stays below the buttons, and the pill hides while Up next is up.

## Polish pass (to check on the real box)

- [ ] **The player is its own file** (`public/player.js`, imported by `app.js`). Nothing in it changed, but it is loaded as a
      second module now: open an episode on the TV app, a phone and a computer, and once with the server unreachable after a
      first visit (the service worker must have `player.js` cached, or the offline downloads page cannot open a saved episode).
- [ ] **The app's files are sent compressed** (`src/shellzip.ts`). The first open after an update should be noticeably
      quicker on the TV and over the tailnet; the browser's network panel shows `content-encoding: br` for `app.js`.
- [ ] **Errors in the player are always a sentence**: a raw "fetch failed" or decoder code is never shown to the family
      (admins still see it underneath). A 404 ("That episode is not available.") offers only Back.

## Decisions left open

- [x] Player title: it stays in the top bar (decided: not moving it).
- [x] The quality button reads "AUTO · 1080p": /info now sends the original's size as `source` (1920x800 counts as 1080p).
- [x] The show page's Download (whole seasons onto the server) is admin only, in the page and on the server.
- [ ] Search: a misspelt name finds shows Flix already knows, but the live BroadcasTheNet lookup still needs the exact
      name, so a misspelt show Flix has never seen is not brought in.

## Left as they are, on purpose

- The logo collapsing out of the player's top bar when the picture starts is intentional (and `test/tv.test.ts` checks
  it).
- No "My List" link in the account menu: there is no My List page to link to.
