// A television is the one client that cannot be tried by hand easily, and 0.3.23-0.3.26 got it wrong in three ways at
// once: the page was laid out at 1920 CSS pixels with an initial-scale, so a WebView drew it one-for-one instead of
// fitting it to the panel (half off-screen) and the .tv zoom rule made every control a third bigger again; the remote's
// arrow keys could not reach the search field, because the focus list only held links and buttons; and the adaptive
// launcher icon drew the mark at the web tile's proportions, so a launcher's crop made it 82% of the visible height.
// These assertions hold the fixed shape of all three, since none of it can be seen without the hardware.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const index = read('public/index.html')
const css = read('public/style.css')
const app = read('public/app.js') + '\n' + read('public/player.js')
const fg = read('android/app/src/main/res/drawable/ic_launcher_foreground.xml')

test('a television lays the page out at 1280 CSS pixels and never with an initial-scale', () => {
  const at = index.indexOf('/Android TV FlixApp/')
  const script = index.slice(index.lastIndexOf('<script>', at), index.indexOf('</script>', at))
  assert.match(script, /width=1280/)
  // initial-scale forced 1280 pixels to be drawn at their own size rather than fitted to the panel: that is the bug.
  assert.doesNotMatch(script, /initial-scale/)
})

test('nothing zooms the page again on a television, and the layout width is under the zoom breakpoints', () => {
  assert.doesNotMatch(css, /html\.tv\s*\{[^}]*zoom/)
  const breakpoints = [...css.matchAll(/@media \(min-width: (\d+)px\) \{ html \{ zoom:/g)].map((m) => Number(m[1]))
  assert.ok(breakpoints.length > 0, 'the desktop zoom breakpoints are still there')
  // The TV's own layout width must stay below them, or a 4K panel would get both the fit-to-panel scale and a zoom.
  assert.ok(Math.min(...breakpoints) > 1280, `smallest zoom breakpoint ${Math.min(...breakpoints)} is above the TV width`)
})

test('a remote can reach text fields: the arrow-key focus list holds inputs', () => {
  const list = app.match(/const FOCUSABLE = '([^']+)'/)?.[1]
  assert.ok(list, 'FOCUSABLE is declared')
  for (const sel of ['input:not([disabled])', 'textarea:not([disabled])', 'select:not([disabled])']) {
    assert.ok(list.includes(sel), `focus list has ${sel}`)
  }
  assert.match(app, /querySelectorAll\(FOCUSABLE\)/, 'the arrow-key navigation uses that list')
})

test('the adaptive launcher icon is scaled to a launcher\'s crop, not the web tile', () => {
  const scale = Number(fg.match(/android:scaleX="([\d.]+)"\s*\n\s*android:scaleY="([\d.]+)"/)?.[1])
  assert.ok(scale > 0 && scale < 1, `the mark is wrapped in a scaling group, found ${scale}`)
  // The mark in a 512 viewport: x 140..372, y 116..396. A launcher shows the inner 72dp of the 108dp canvas.
  const VISIBLE = 72, CANVAS = 108, VIEW = 512
  const heightShare = (280 * scale) / VIEW / (VISIBLE / CANVAS)
  assert.ok(heightShare > 0.5 && heightShare < 0.7, `mark is ${Math.round(heightShare * 100)}% of the visible height`)
  const corner = Math.hypot(116, 140) * scale            // furthest point from the mark's centre
  const safe = (VISIBLE / 2 - 3) * (VIEW / CANVAS)       // Android's 66dp safe circle
  assert.ok(corner < safe, `corner ${Math.round(corner)} stays inside the ${Math.round(safe)} safe circle`)
})

test('TV playback settles the wait layer only after the picture advances', () => {
  assert.match(css, /\.p-wait\.settled\s*\{\s*visibility:\s*hidden;\s*transition:\s*none;/)
  assert.match(app, /function revealWait\(settled = false\)\s*\{[\s\S]*?if \(isTv\) \{ layer\.classList\.add\('tvfade'\); setTimeout\(\(\) => \{ if \(alive && layer\.classList\.contains\('gone'\)\) layer\.classList\.add\('settled'\) \}, 520\) \}\s*else if \(settled\) layer\.classList\.add\('settled'\)/)
  // The picture has to be PLAYING to settle it -- not merely reported as a clock that moved on. Since the Single Ladies
  // stall the rule is a running element holding data at its playhead (public/playclock.js), so a copy plan that re-seeks
  // backwards still takes the wait screen down.
  assert.match(app, /if \(started && !holding && isPlaying\(v\)\) revealWait\(true\)/)
  // A WebView that never fires 'playing' still gets the show: the clock moving starts it.
  assert.match(app, /v\.addEventListener\('playing', firstFrame, \{ once: true \}\)/)
  assert.match(app, /if \(moving\) firstFrame\(\)/)
  assert.match(app, /const firstFrame = \(\) => \{\s*if \(started\) return/)
  assert.match(app, /function restoreWait\(\)\s*\{[\s\S]*?remove\('gone', 'settled', 'tvfade'\)/)
  assert.doesNotMatch(app, /waitHideT/)
  assert.match(app, /const reveal = \(\) => \{ holding = false; revealWait\(\);/)
})

test('on a television the logo and the black fade out together, then the layer is settled', { skip: !existsSync(process.env.CHROMIUM_PATH ?? '/usr/bin/chromium') }, async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    await page.setContent(`<html class="tv"><style>${css}</style><div id="wait" class="p-wait"><div class="mark"><span class="mark-lift">F</span></div></div></html>`)
    await page.$eval('#wait', (el) => el.classList.add('gone', 'tvfade'))
    await page.waitForTimeout(200)
    const mid = await page.$eval('#wait', (el) => { const c = getComputedStyle(el); return { o: Number(c.opacity), vis: c.visibility, bg: c.backgroundColor, mark: Number(getComputedStyle(el.querySelector('.mark')!).opacity) } })
    assert.ok(mid.o > 0.05 && mid.o < 0.95, `part-way through the fade (${mid.o})`)
    assert.equal(mid.vis, 'visible')
    assert.equal(mid.bg, 'rgb(0, 0, 0)', 'the black fades with the logo rather than vanishing first')
    assert.equal(mid.mark, 1, 'the logo itself does not fade on its own')
    await page.waitForTimeout(400)
    assert.equal(await page.$eval('#wait', (el) => Number(getComputedStyle(el).opacity)), 0)
    await page.$eval('#wait', (el) => el.classList.add('settled'))
    assert.equal(await page.$eval('#wait', (el) => getComputedStyle(el).display), 'none')
  } finally { await browser.close() }
})

test('settling cancels the delayed visibility transition in Chromium', { skip: !existsSync(process.env.CHROMIUM_PATH ?? '/usr/bin/chromium') }, async () => {
  const executablePath = process.env.CHROMIUM_PATH ?? '/usr/bin/chromium'
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    await page.setContent(`<style>${css}</style><div id="wait" class="p-wait"></div>`)
    const initial = await page.$eval('#wait', (element) => getComputedStyle(element).visibility)
    assert.equal(initial, 'visible', 'the wait layer starts visible')
    await page.$eval('#wait', (element) => element.classList.add('gone'))
    await page.waitForTimeout(500)
    const waiting = await page.$eval('#wait', (element) => {
      const style = getComputedStyle(element)
      return { visibility: style.visibility, transition: style.transition }
    })
    assert.equal(waiting.visibility, 'visible', 'the delayed visibility transition is still pending at 500ms')
    assert.match(waiting.transition, /visibility 0s linear 1\.25s/)
    const settled = await page.$eval('#wait', (element) => {
      element.classList.add('settled')
      const style = getComputedStyle(element)
      return { visibility: style.visibility, transition: style.transition }
    })
    assert.deepEqual(settled, { visibility: 'hidden', transition: 'none' })
  } finally {
    await browser.close()
  }
})

test('the Flix logo leaves the player with the wait screen, so it never sits over the show', async () => {
  // Revealing the picture marks the player live; the wait screen coming back takes that away again.
  assert.match(app, /function revealWait\(settled = false\)\s*\{[\s\S]*?pl\.classList\.add\('live'\)/)
  assert.match(app, /function restoreWait\(\)\s*\{[\s\S]*?pl\.classList\.remove\('live'\)/)
  // The mark on the wait screen drops to the middle and blinks out on reveal (a television cuts straight to the show).
  assert.match(css, /\.p-wait\.gone \.mark \{ animation: markDrop/)
  const executablePath = ['/opt/pw-browsers/chromium', process.env.CHROMIUM_PATH].find((p) => p && existsSync(p))
  if (!executablePath) return
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    await page.setContent(`<style>${css}</style><div class="player" id="pl"><div class="p-top"><span class="p-mark"><svg></svg></span></div></div>`)
    assert.equal(await page.$eval('.p-mark', (e) => getComputedStyle(e).opacity), '1', 'the logo is up while the episode loads')
    await page.$eval('#pl', (e) => e.classList.add('live'))
    await page.waitForTimeout(1200)
    const after = await page.$eval('.p-mark', (e) => ({ opacity: getComputedStyle(e).opacity, width: getComputedStyle(e).width }))
    assert.deepEqual(after, { opacity: '0', width: '0px' }, 'the logo has faded out of the top bar once the show is playing')
  } finally { await browser.close() }
})

test('Downloads lists only what is saved on this device, and the phone download button keeps its size', () => {
  const view = app.slice(app.indexOf('async function downloadsView'), app.indexOf('async function offlinePlayView'))
  assert.doesNotMatch(view, /dl\.active\.entries\(\)|dl-active|Downloading on the server/, 'nothing in progress is listed on Downloads')
  assert.doesNotMatch(read('public/downloads.js'), /on the server/, 'progress never mentions the server fetching the episode')
  // A max-width in ch is zero at font-size 0, which shrank the phone button to a hairline.
  assert.match(css, /\.ep \.eside \.dlb \{[^}]*max-width: none;[^}]*font-size: 0;/)
})

test('the loading logo never moves when the line and the bar arrive: they hang from a row of their own', () => {
  assert.doesNotMatch(app, /glideWait/, 'no script chases the layout any more')
  assert.match(app, /<div class="p-under">(<div class="p-frame"[^>]*><\/div><div class="p-title".*?<\/span><\/div>)?<div id="msg" role="status"><\/div>.*id="cnc" hidden>Cancel<\/button><\/div><\/div><\/div>`/)
  assert.match(css, /\.p-wait \{[^}]*display: grid; grid-template-rows: minmax\(0, 1fr\) auto minmax\(0, 1fr\);/)
  assert.match(css, /\.p-wait > \.mark \{ grid-row: 2; \}/)
  assert.match(css, /\.p-under \{ grid-row: 3; align-self: start;/)
})

test('no room: a person pressing Download hears "Whoa there, tiger!", the next episode starting on its own hears "running low"', () => {
  assert.match(app, /auto \? 'We’re running low on space' : 'Whoa there, tiger!'/)
  assert.match(app, /if \(e\.space && !play && alive\) \{ if \(await spaceModal\(\{ need: e\.need, auto: autoRun > 0 \}\) && alive\) return begin\(\) \}/, 'the player offers to make room, then tries again')
  assert.match(app, /if \(space && need > 0 && need > space\.room && !\(await makeRoom\(need\)\)\) return/, 'the Download sheet opens it instead of refusing')
  assert.match(app, /space: !!data\.space, need: Number\(data\.need\) \|\| 0/, 'a refusal for space is told apart from any other')
})

test('the next episode held back for space pauses the show and asks, once per episode', () => {
  assert.match(app, /const title = interrupt \? 'Sorry for the interruption'/)
  assert.match(app, /api\('\/api\/prefetch', where\)\.then\(\(r\) => \{ if \(r\?\.noRoom && alive\) noRoomNext\(where, r\.noRoom\.need\) \}\)/)
  assert.match(app, /if \(askedRoom \|\| !alive \|\| document\.querySelector\('\.pin-modal'\)\) return/, 'never twice, never over another box')
  assert.match(app, /if \(wasPlaying && alive\) v\.play\(\)/, 'the show carries on afterwards')
})

test('a trailer is on screen under two seconds after the press: what it needs is fetched while the show is only highlighted', () => {
  assert.match(app, /const PREVIEW_HOLD_MS = 1000/)
  assert.match(app, /const PREVIEW_GROW_MS = 700/)
  assert.match(app, /if \(!id \|\| noTrailer\.has\(id\) \|\| !onHome\(\) \|\| blocked\(\)\) return/, 'only on Home, only with trailers switched on')
  // Warmed once the highlight rests on it for a moment, not on every press of a held arrow key.
  assert.match(app, /warmT = setTimeout\(\(\) => \{ if \(document\.activeElement === t\) warm\(t\) \}, 350\)/)
  assert.match(css, /\.p-wait:has\(> \.mark\) \.p-glass:not\(\[hidden\]\) \{ display: grid; \}/, 'the facts show on a laptop and a phone on its side too')
})

test('Discover is a band of rows, one per genre in trending order, with nothing to pick', () => {
  assert.match(app, /fetch\('\/api\/discover\?rows=1'\)/, 'one request fills every row')
  assert.match(app, /<section id="disc" class="disc-band">/, 'on a band of its own')
  assert.doesNotMatch(app, /id="discgrid"|id="discsort"|id="discg"/, 'no grid, no genre or order pickers')
  assert.match(css, /\.disc-band::before \{/, 'the band has its own background')
})

test('a first download shows the trailer in the frame, facts under it and the bar, and nothing else', () => {
  assert.match(app, /if \(previewsOn\(\) && navigator\.onLine\) frameTrailer\(\)/, 'the Profile trailer switch is honoured here too')
  assert.match(app, /frameTr\?\.\(settled \|\| isTv\)/, 'the trailer goes the moment the episode does; at once on a television, whose decoder is starting')
  assert.match(app, /clearTimeout\(stuckT\); frameTr\?\.\(true\);/, 'leaving the player stops it')
  assert.match(app, /introOff\(true\); frameTr\?\.\(true\); \$\('#wait'\)\?\.classList\.remove\('first'\)/, 'an error stops it and gets its message back')
  assert.doesNotMatch(app, /TIPS\[/, 'no tips')
  assert.match(css, /\.p-wait\.first:has\(> \.mark\) #msg, \.p-wait\.first:has\(> \.mark\) \.p-why \{ display: none; \}/, 'no status line or explanation')
})

test('every episode opens on the warp logo; only an episode still to fetch swaps it for the framed wait screen', () => {
  assert.match(app, /<div class="p-wait intro" id="wait">\$\{warpIntro\(\)\}<div class="p-art"/, 'the opening sits inside the wait layer, so it leaves with it')
  assert.match(app, /if \(play\.firstTime\) introOff\(\)/, 'a first fetch hands over to the wait screen as soon as /api/watch says so')
  assert.match(css, /\.p-wait\.intro > \.p-under, \.p-wait\.intro > \.p-art \{ display: none; \}/, 'the wait screen comes in after the logo lands, not behind the opening')
  assert.match(app, /\$\('\.mark'\)\?\.remove\(\); introOff\(true\); frameTr\?\.\(true\); \$\('#wait'\)\?\.classList\.remove\('first'\); restoreWait\(\)/, 'an error never shows under the opening')
  assert.doesNotMatch(app, /introOff\(\), 9000/, 'an episode already on the box keeps the logo however long it takes to start: no timer swaps in the download screen')
  assert.match(app, /if \(frac < 0\.999\) introOff\(\)/, 'only a file the server says is still arriving gets the download screen')
  assert.match(css, /html\.tv \.p-intro \.pi-fx i, html\.tv \.p-intro \.pi-flash \{ mix-blend-mode: normal; \}/, 'no blending on a television')
})

test('a remote reaches the logo: Left and Right leave a text field at the edge of its text', () => {
  assert.match(app, /const leaves = typing && isTv && dir && el\.tagName === 'INPUT' && \(dir\[0\] === 0 \|\| atEdge\(\)\)/)
})

test('a television eases its own scrolling and animates the focus ring on the compositor only', () => {
  assert.match(app, /function easeScroll\(box, prop, to\)/)
  assert.match(app, /if \(isTv\) easeScroll\(window, 'scrollTop', y\)/)
  assert.match(app, /if \(isTv\) easeScroll\(p, 'scrollLeft', p\.scrollLeft \+ dxs\)/)
  assert.match(css, /html\.tv, html\.tv \.row-scroll \{ scroll-behavior: auto; \}/)
  assert.match(css, /html\.tv \.tile:focus \.poster \{ transform: scale\(1\.07\); will-change: transform;/)
  assert.doesNotMatch(css, /html\.tv \.poster \{[^}]*will-change: transform/, 'not a layer per poster')
})

test('a television has no downloads: no page, no buttons, nothing kept in its storage', () => {
  assert.match(app, /const canDownload = !isTv && dl\.supported\(\)/)
  assert.match(app, /if \(isTv\) dl\.clear\(\)/)
  assert.match(app, /\$\{canDownload \? '<a href="#\/downloads">Saved on this device<\/a>' : ''\}/)
  assert.match(app, /const canSave = \(e\) => canDownload && /)
  assert.match(app, /\(parts\[0\] === 'downloads' \|\| parts\[0\] === 'offplay'\) && !canDownload\) \{ clearTimeout\(slow\); go\('#\/'\); return \}/)
  assert.match(app, /if \(!e\.gate && canDownload && \(await dl\.list\(\)\)\.length\)/)
  assert.match(read('public/downloads.js'), /export async function clear\(\)/)
})

test('the logo cannot stay up over a playing show: the layer is settled by the clock and a watchdog takes it down', () => {
  assert.match(app, /setTimeout\(\(\) => \{ if \(alive && layer\.classList\.contains\('gone'\)\) layer\.classList\.add\('settled'\) \}, isTv \? 1300 : EXIT_MS\)/)
  assert.match(app, /const EXIT_MS = 2000/)
  assert.match(app, /const liveWatch = setInterval\(/)
  assert.match(app, /if \(!moving \|\| \$\('#again'\)\) return/)
})

test('a show that is playing takes the wait screen down even mid-hold, at HAVE_CURRENT_DATA, or after a source swap', () => {
  // The watchdog no longer stands aside while the intro hold is on, and a running element at readyState 2 with data at
  // its playhead counts -- a clock that went forward is not the test (a seek moves it backwards).
  assert.doesNotMatch(app, /castingOnly \|\| holding \|\| layer\.classList\.contains\('settled'\)/)
  assert.match(app, /const moving = isPlaying\(v\)/)
  assert.match(read('public/playclock.js'), /export function isPlaying\(v\) \{[^}]*!v\.paused && !v\.ended && v\.readyState >= 2 && holdsDataAt\(v, v\.currentTime\)/)
  assert.match(app, /if \(holding\) \{ clearTimeout\(holdT\); holding = false;/)
  // Every later 'playing' (after a stall, a retry, a reload) takes it down too, not only the first.
  assert.match(app, /v\.addEventListener\('playing', \(\) => \{ fileRetry = false; if \(started && !holding\) revealWait\(true\) \}\)/)
  // A new source drops the old one's hold.
  assert.match(app, /started = false\n[^\n]*\n[^\n]*\n\s*clearTimeout\(holdT\); holding = false/)
})

test('the Queue leads with the shows the most peers are downloading, and holds them back from the other rows', () => {
  const server = read('src/server.ts'), catalog = read('src/catalog.ts')
  assert.match(catalog, /leechers=excluded\.leechers/)
  assert.match(catalog, /int\(x\.Leechers\)\)/)
  assert.match(server, /MAX\(leechers\) AS n FROM releases WHERE leechers > 0 AND COALESCE\(seeders, 0\) > 0 AND fetched_at > \?/)
  assert.match(server, /\.sort\(\(a, b\) => peers\.get\(b\.id\)! - peers\.get\(a\.id\)! \|\| b\.latest - a\.latest\)/)
  assert.match(server, /grab\.forEach\(\(r\) => taken\.add\(r\.id\)\)/)
  assert.match(app, /if \(home\.grab\?\.length\) \{ pool = home\.grab; title = 'Most wanted right now'; used = null \}/)
})

test('a television rail leaves room for the highlighted poster ring at its start, without moving the row', () => {
  const rail = css.match(/html\.tv \.row-scroll \{ padding: (\d+)px \d+px \d+px (\d+)px; margin: -(\d+)px -(\d+)px 0; \}/)
  assert.ok(rail, 'the TV rail rule sets padding and an offsetting margin')
  const [top, left, mTop, mLeft] = rail.slice(1).map(Number)
  // scale(1.07) on a 168px-wide, 252px-tall poster plus a 3px ring stands about 9px out sideways and 12px on top.
  assert.ok(left >= 12 && top >= 15, `room for the ring: left ${left}px, top ${top}px`)
  assert.equal(left, mLeft, 'the margin gives back exactly the extra left padding')
  assert.equal(top - mTop, 8, 'the posters stay where the 8px top padding had them')
})

test('only transform and opacity ease on a television after a remote press', () => {
  // A colour or shadow easing over several frames repaints the whole page on each of them; that was the TV's stutter.
  assert.match(css, /html\.tv \.tile \.tt \{ transition: none; \}/)
  assert.match(css, /html\.tv a:focus, html\.tv button:focus, html\.tv \[tabindex\]:focus \{ transition: transform \.15s var\(--ease\); \}/)
  assert.match(css, /html\.tv \.tile:focus \.poster \{ transition: transform \.18s var\(--ease\); \}/)
  assert.doesNotMatch(css, /@keyframes sweep \{[^}]*left:/, 'the loading shine moves by transform, not by left')
})

test('on a television the logo never animates over the picture, and a moving clock clears the spinner', () => {
  // The bloom-and-dissolve exit played over the first second of the show, exactly when the TV's chip starts the decoder,
  // and stuttered there. On a TV the whole layer fades as one surface instead (opacity only), with nothing inside it
  // animating, and is settled (display: none) half a second later.
  assert.match(app, /if \(isTv\) \{ layer\.classList\.add\('tvfade'\)/)
  assert.match(css, /html\.tv \.p-wait\.gone\.tvfade \{ background: #000; opacity: 0; visibility: visible; transition: opacity \.45s ease;/)
  assert.match(css, /html\.tv \.p-wait\.gone\.tvfade \*, html\.tv \.p-wait\.gone\.tvfade \*::before \{ animation-play-state: paused !important; transition: none !important; \}/)
  // A TV WebView can play at readyState 2 and never fire 'playing' or 'canplay' after a stall, so the ring is taken down
  // by the clock moving, not only by those events.
  assert.match(app, /v\.addEventListener\('timeupdate', \(\) => \{ if \(!v\.paused && !v\.seeking && spinT >= 0 && v\.currentTime > spinT\) spin\(false\)/)
  // And the seek guard counts playing on from the seek target as healthy instead of reloading a working picture.
  assert.match(app, /const going = \(\) => el\.readyState >= 3 \|\| el\.ended \|\| \(!el\.paused && el\.currentTime > t \+ 0\.5\)/)
  assert.doesNotMatch(app, /if \(!live\(\) \|\| el\.readyState >= 3/)
})

test('a television glides scrolls on the compositor: one jump of the scroll position, then a transform eased away', () => {
  const body = app.slice(app.indexOf('function easeScroll('), app.indexOf('function revealStop('))
  // No scrollTop written frame by frame from script: that waited on the TV's busy main thread on every frame.
  assert.doesNotMatch(body, /requestAnimationFrame/)
  assert.match(body, /sc\[prop\] = to/)
  // On `translate` where the WebView has it, so a highlighted pill's own scale is not replaced during the slide.
  assert.match(body, /el\.animate\(\[glideFrame\(axis, start\), glideFrame\(axis, 0\)\]/)
  assert.match(app, /CSS\.supports\('translate', '1px 0px'\) \? 'translate' : 'transform'/)
  // A press mid-glide carries on from where the content is drawn, and the reveal measures where things will land.
  assert.match(body, /const carry = glideOffset\(sc\)/)
  assert.match(app, /const pageOff = isTv \? glideOffset\(document\.scrollingElement\) : 0/)
})
