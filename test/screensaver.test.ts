// The sit-back screensavers: the player's artwork after 60 seconds paused (counted from the pause), and the home page's slideshow staying
// away while a trailer is playing -- it used to fade posters over a running trailer, two moving pictures at once.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const app = ['app', 'player'].map((f) => readFileSync(new URL(`../public/${f}.js`, import.meta.url), 'utf8')).join('\n')
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8')
const line = (re: RegExp) => app.split('\n').find((l) => re.test(l)) ?? ''

test('paused playback sits back after 60 seconds, counted from the pause', () => {
  const wake = line(/idleT = setTimeout\(\(\) => \{ if \(v && v\.paused\)/)
  assert.ok(wake, 'the paused-playback timer is still there')
  assert.match(wake, /\}, 60000\)/, '60 seconds')
  assert.match(app, /addEventListener\('pause', \(\) => \{ if \(alive && started && !holding\) wake\(\) \}\)/, 'pausing restarts the count (not the intro\'s own hold behind the logo)')
})

test('the home slideshow is put away when a trailer starts, and comes back after', () => {
  // The three declarations that decide it, exactly as they are in app.js, run over a stand-in slideshow.
  const from = app.indexOf('let trailersOn = 0')
  const to = app.indexOf('\n', app.indexOf('const trailerStopped'))
  assert.ok(from > 0 && to > from, 'the trailer counter is where the home page can see it')
  const body = app.slice(from, to).replace('const artShows = new Set()', '')
  const shows = [{ hidden: 0, armed: 0, hide() { this.hidden++ }, arm() { this.armed++ } }]
  // eslint-disable-next-line no-new-func
  const { trailerStarted, trailerStopped } = new Function('artShows', body + '\nreturn { trailerStarted, trailerStopped }')(new Set(shows) as any)
  trailerStarted()
  assert.equal(shows[0].hidden, 1, 'the slideshow is taken away at once')
  trailerStarted()
  trailerStopped()
  assert.equal(shows[0].armed, 0, 'a second trailer is still playing: nothing comes back yet')
  trailerStopped()
  assert.equal(shows[0].armed, 1, 'and once the last one stops, the slideshow is armed again')
})

test('a slideshow that fires while a trailer plays looks again later instead of showing', () => {
  const start = app.slice(app.indexOf('const start = () => {'), app.indexOf('const hide = () =>'))
  assert.match(start, /if \(trailersOn\)/, 'the guard is in start()')
  assert.match(start, /setTimeout\(start, ART_HOLD_MS\)/, 'and it tries again rather than giving up for good')
  assert.match(app, /for \(const s of artShows\) s\.hide\(\)/, 'a trailer starting takes the slideshow away')
  assert.match(app, /for \(const s of artShows\) s\.arm\(\)/, 'and it is armed again once the last one stops')
})

test('the preview is a card that grows in its row, never a pop-up over it', () => {
  assert.match(css, /\.tile\.pv-grow \{/, 'the tile grows')
  assert.match(css, /\.row-scroll\.pv-row/, 'its row makes the room')
  assert.doesNotMatch(css, /\.pv \{ position: fixed/, 'the floating card is gone')
  assert.doesNotMatch(app, /card\.style\.cssText = `left:/, 'and so is its positioning code')
  // The trap that made a playing trailer invisible: one id selector outranks a class chain.
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /#pvt\b/, 'no id selector may style the player')
  assert.match(css, /\.tile\.pv-live \.pv-veil(, [^{]+)? \{ opacity: 0/, 'the picture is revealed by a class-only rule, taking the poster veil away')
  // A WebView can give a video that starts inside an invisible frame no picture at all: the player itself is never faded.
  const player = /\.pv-stage > :not\(\.pv-veil\) \{([^}]*)\}/.exec(css)
  assert.ok(player, 'the player has its own rule')
  assert.doesNotMatch(player![1], /opacity/, 'and it never sets the player\'s opacity')
})
