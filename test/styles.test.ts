// The stylesheet's own fixes, held by its text: each of these is a rule a browser test cannot run here (no Chromium), and
// most of them are about a device (a television, a notched iPhone, a 1920-pixel monitor) that no test machine is.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const raw = read('public/style.css')
const index = read('public/index.html')
// Comments say what a rule used to be; only the rules themselves count.
const css = raw.replace(/\/\*[\s\S]*?\*\//g, '')
/** Every rule body whose selector list holds exactly `sel` (compared with whitespace squeezed). */
const bodies = (sel: string) => {
  const out: string[] = []
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sels = m[1].split(/,(?![^(]*\))/).map((s) => s.trim().replace(/\s+/g, ' '))
    if (sels.includes(sel)) out.push(m[2])
  }
  return out
}
const rule = (sel: string) => bodies(sel).join(';')

test('the player\'s top-bar title is drawn: only the wait screen\'s own title is hidden (B63)', () => {
  assert.doesNotMatch(css, /(^|[},]\s*)\.p-title\s*[,{][^}]*display:\s*none/m, 'no unscoped rule hides .p-title')
  assert.match(rule('.p-wait .p-title'), /display: none/)
  // The wait screen's inline title styles stay on the wait screen: on the top bar they made the name 22px and inline.
  assert.doesNotMatch(css, /(^|[},])\s*\.p-title b \{ display: inline/m)
  assert.match(rule('.p-top .p-title b'), /text-overflow: ellipsis/)
})

test('the facts card keeps its cell on the first-download screen while it is still hidden (B64)', () => {
  assert.match(rule('.p-wait.first:has(> .mark) .p-glass[hidden]'), /display: grid !important;[^}]*visibility: hidden/)
  // ...and with no facts to come, it goes altogether, outranking that.
  assert.match(rule('.p-wait.first.nofacts:has(> .mark) .p-glass[hidden]'), /display: none !important/)
})

test('full-height sizes are divided by the wide-screen zoom (B65)', () => {
  assert.match(css, /@media \(min-width: 1700px\) \{ html \{ zoom: 1\.25; --zoom: 1\.25; \} \}/)
  for (const sel of ['main#app', '.auth-wrap', '.boot', '.who-wrap']) assert.match(rule(sel), /min-height: calc\(100vh \/ var\(--zoom, 1\)\)/, sel)
  assert.match(rule('.page-msg'), /min-height: calc\(100dvh \/ var\(--zoom, 1\)\)/)
  for (const sel of ['.hero', '.sk-hero']) assert.match(rule(sel), /min-height: min\(80vh \/ var\(--zoom, 1\), 56\.25vw \/ var\(--zoom, 1\), 860px\)/, sel)
  assert.doesNotMatch(css, /min-height: 100d?vh/, 'no full-height size left undivided')
})

test('on a television the trailer\'s box wears the focus ring, which its clipping cut off the button (B66)', () => {
  assert.match(rule('.trailer'), /overflow: hidden/)
  assert.match(rule('html.tv .trailer:has(> .tr-play:focus)'), /box-shadow: var\(--tv-ring\)/)
  assert.match(rule('html.tv .tr-play:focus'), /box-shadow: none/)
})

test('the top bar clears an iPhone\'s status bar (B113)', () => {
  assert.match(index, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">/)
  assert.match(rule(':root'), /--sat: env\(safe-area-inset-top, 0px\)/)
  const top = rule('header#top')
  assert.match(top, /height: calc\(66px \+ var\(--sat\)\)/)
  assert.match(top, /padding: var\(--sat\) /)
  // What sits under the bar moves down with it.
  for (const sel of ['.page-top', '.snav', '.hbanner', '#top > .menu', '.s-back']) assert.match(rule(sel), /var\(--sat\)/, sel)
})

test('a television\'s loading Home has tiles the size of the real ones (B114)', () => {
  const block = css.slice(css.indexOf('@media (max-height: 620px) {\n  html.tv .row-scroll > .tile:not(.pv-grow)'))
  const real = block.match(/html\.tv \.row-scroll > \.tile:not\(\.pv-grow\)[^{]*\{ width: (\d+)px; \}/)?.[1]
  const sk = block.match(/html\.tv \.sk-tile \{ width: (\d+)px; \}/)?.[1]
  assert.ok(real && sk, 'both sizes are in the TV block')
  assert.equal(sk, real)
})

test('a highlighted Skip intro still fades on a television (B115)', () => {
  assert.match(rule('html.tv .p-skip:focus'), /transition: transform \.15s var\(--ease\), opacity \.3s ease, translate \.3s ease/)
})

test('reduced motion settles everything but a television, whose exceptions then hold (B116)', () => {
  const blankets = [...css.matchAll(/([^{}]*)\{[^{}]*animation-duration: \.01ms !important/g)].map((m) => m[1].trim())
  assert.equal(blankets.length, 1, 'one blanket rule')
  assert.equal(blankets[0], 'html:not(.tv), html:not(.tv) *, html:not(.tv) *::before, html:not(.tv) *::after')
})

test('the Ready card stands clear of the player\'s bar (B117)', () => {
  assert.match(rule('html.in-player .ready-card'), /bottom: max\(124px/)
  assert.match(rule('html.tv.in-player .ready-card'), /bottom: 150px/)
})

test('buttons and badges have no backdrop blur, and the light holds still under the big frosted surfaces (I8, I31)', () => {
  for (const sel of ['.btn', '.icon-btn', '.arrow', '.wide-play', '.wide-pill', '.qact', '.ep .thumb .play', '.brand svg', '.avatar', '.p-resume', '.p-next', '.ready-card']) {
    assert.doesNotMatch(rule(sel), /backdrop-filter: blur/, sel)
  }
  assert.doesNotMatch(rule('.p-mean, .ready-card') + bodies('.ready-card').join(';'), /backdrop-filter: blur/)
  assert.match(rule('header#top.solid > .search'), /backdrop-filter: none/)
  assert.match(css, /html:has\(> body > header#top\.solid\) #ambient i, html:has\(\.auth-wrap\) #ambient i, html:has\(\.pin-modal\) #ambient i \{ animation-play-state: paused; \}/)
})

test('a television drops the blurs and the mask its blanket rules missed (I28, I29, I30)', () => {
  assert.match(rule('html.tv .snav::before'), /backdrop-filter: none/)
  assert.match(rule('html.tv .p-wait:has(> .mark) .p-art img'), /filter: none/)
  assert.match(rule('html.tv .hero .hero-tr'), /mask-image: none/)
  assert.match(rule('html.tv .hero-tr::after'), /linear-gradient\(to bottom, transparent 46%/)
})

test('the slideshow does not draw its always-covered poster layer (I60)', () => {
  // The layer is gone altogether: every slide is wide art that covers the screen, so the blurred poster under it was a
  // download, a decode and a full-screen blur every slide for nothing.
  assert.doesNotMatch(readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), /arts-bg/)
  assert.doesNotMatch(css, /\.arts-bg/)
})

test('the hold glow and the loading shines move by transform and opacity only (I61, I62)', () => {
  assert.doesNotMatch(css, /@property --pv-a/)
  assert.doesNotMatch(rule('.pv-glow > b'), /filter:/)
  const kf = (name: string) => css.match(new RegExp(`@keyframes ${name} \\{([^@]*?\\})\\s*\\}`))?.[1] ?? ''
  for (const name of ['shimmer', 'barShine']) {
    assert.ok(kf(name), `${name} exists`)
    assert.doesNotMatch(kf(name), /background-position/, name)
    assert.match(kf(name), /transform: translateX/, name)
  }
  assert.doesNotMatch(rule('.skel'), /animation|background-size/)
})

test('the blurred stand-in billboard does not drift under its blur (I63)', () => {
  assert.doesNotMatch(rule('.bd.blur') + rule('.hero .bd.blur.in'), /transform \d/)
  assert.match(rule('.hero .bd.blur.in'), /transition: opacity 1\.4s/)
})

test('no @keyframes is declared that nothing uses (I65)', () => {
  const js = ['app', 'player'].map((f) => read(`public/${f}.js`)).join('\n')
  for (const name of new Set([...css.matchAll(/@keyframes ([\w-]+)/g)].map((m) => m[1]))) {
    const uses = css.split(new RegExp(`(?<![\\w-])${name}(?![\\w-])`)).length - 1
    const decls = css.split(`@keyframes ${name} `).length - 1
    assert.ok(uses > decls || new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(js), `${name} is used`)
  }
})
