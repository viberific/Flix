// The Android app (android/) cannot be built or run here: there is no Android SDK, TV or car. These hold the shape of
// its fixes, so a later edit cannot quietly undo one: the car screen stays covered until the car says it is parked; only
// the server's own pages stay in the WebView and reach its bridges; the self-update neither loops through Settings nor
// closes an episode; the native player takes audio focus, survives an overlay and lets go in the background; the media
// session is off while the app is out of sight; and the sign-in is not carried by backups.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const src = 'android/app/src/main/java/com/viberific/flix/'
const main = read(src + 'MainActivity.java')
const native = read(src + 'NativeVideo.java')
const media = read(src + 'FlixMedia.java')
const updater = read(src + 'Updater.java')
const trust = read(src + 'PageTrust.java')
const screen = read(src + 'car/FlixScreen.java')
const service = read(src + 'car/FlixCarService.java')
const manifest = read('android/app/src/main/AndroidManifest.xml')

test('the car screen counts an unknown speed as moving, asks for the speed permission, and needs a host that gives it', () => {
  assert.match(screen, /private boolean moving = true;/)
  assert.doesNotMatch(screen, /treated as parked/)
  // A reading that is not a speed covers the page; only a real one under the threshold uncovers it.
  assert.match(screen, /if \(!known\(v\)\) \{ setMoving\(true, WHY_UNKNOWN\); return; \}/)
  assert.match(screen, /Math\.abs\(v\.getValue\(\)\) > MOVING_MPS/)
  assert.match(screen, /requestPermissions\(Collections\.singletonList\(CAR_SPEED\)/)
  assert.match(manifest, /androidx\.car\.app\.minCarApiLevel" android:value="3"/)
})

test('only the real car hosts may bind to the car service outside a debuggable build', () => {
  assert.match(service, /hosts_allowlist_sample/)
  assert.match(service, /FLAG_DEBUGGABLE\) != 0\) \{\s*return HostValidator\.ALLOW_ALL_HOSTS_VALIDATOR;/)
})

test('outside pages leave the WebView, and every bridge call checks that the page is the server\'s', () => {
  assert.doesNotMatch(main, /return false; \/\/ everything, sign-in links included, stays inside the app/)
  assert.match(main, /if \(trust\.keeps\(req\)\) return false;\s*openOutside\(req\.getUrl\(\)\);/)
  assert.match(trust, /if \(!req\.isForMainFrame\(\)\) return true;/)
  // Every page call goes through the trusted path, apart from stop(), which can only let go of the player.
  for (const call of ['load', 'play', 'pause']) assert.match(native, new RegExp(`public void ${call}\\([^)]*\\) \\{ fromPage\\(`))
  assert.match(native, /if \(destroyed \|\| !trust\.owns\(web\.getUrl\(\)\)\) return;/)
  for (const call of ['ready', 'state']) assert.match(media, new RegExp(`public void ${call}\\([^)]*\\) \\{\\s*fromPage\\(`))
  assert.match(media, /public void end\(\) \{ fromPage\(this::idle\); \}/)
  assert.match(screen, /return !trust\.keeps\(req\);/)
  assert.match(screen, /trust\.owns\(web\.getUrl\(\)\)\) setImmersive\(on\)/)
})

test('PageTrust: origins, redirects and the app\'s own load', () => {
  assert.match(trust, /if \(port < 0\) port = scheme\.equals\("https"\) \? 443 : 80;/)
  assert.match(trust, /if \(redirect \|\| appLoad\) \{ origins\.add\(o\); return true; \}/)
  assert.match(main, /trust\.loading\(\);\s*web\.loadUrl\(url\);/)
  assert.match(main, /public void onPageFinished\(WebView view, String url\) \{ trust\.loaded\(\); \}/)
})

test('the car screen keeps its page across another app on the car screen, and reloads only the server it is pointed at', () => {
  assert.match(screen, /display\.setSurface\(surface\.getSurface\(\)\);/)
  assert.match(screen, /if \(display != null\) display\.setSurface\(null\);/)
  assert.match(screen, /openWeb\(lastUrl != null && trust\.owns\(lastUrl\) \? lastUrl : server\);/)
  const destroyed = screen.slice(screen.indexOf('public void onSurfaceDestroyed'))
  assert.doesNotMatch(destroyed.slice(0, destroyed.indexOf('\n    }')), /teardown\(\)/)
})

test('the self-update asks for the install permission once per version and never installs over an open episode', () => {
  assert.doesNotMatch(updater, /lastCheck = 0; \} \/\/ look again as soon as the user is back/)
  assert.match(updater, /if \(prefs\(a\)\.getLong\(KEY_ASKED_CODE, 0\) == remote\) return;/)
  assert.match(updater, /public static void check\(Activity a\) \{\s*if \(watching\) return;/)
  assert.match(updater, /if \(watching\) \{\s*pi\.abandonSession\(id\);/)
  assert.match(media, /Updater\.watching = true;/)
  assert.match(media, /private void idle\(\) \{\s*Updater\.watching = false;/)
})

test('the native player: audio focus, no pause on an overlay, quiet in the background, nothing after destroy', () => {
  assert.match(native, /\.setAudioAttributes\(sound, true\)/)
  assert.doesNotMatch(main, /nativeVideo\.onPause\(\)/)
  assert.doesNotMatch(native, /void onPause\(\)/)
  assert.match(native, /if \(player == null \|\| hidden \|\| destroyed\) return;\s*send\(\);/)
  assert.match(native, /player\.stop\(\);\s*idled = true;/)
  assert.match(native, /if \(idled\) \{ idled = false; player\.prepare\(\); \}/)
  assert.match(main, /nativeVideo\.destroy\(\)/)
  assert.match(native, /void destroy\(\) \{\s*destroyed = true;/)
})

test('out of sight: the media session is off, the timers are paused (not under the car screen), the screen may sleep', () => {
  assert.match(media, /if \(!visible && !"pause"\.equals\(cmd\) && !"stop"\.equals\(cmd\)\) return;/)
  assert.match(media, /session\.setActive\(on\);/)
  assert.match(main, /media\.setVisible\(false\)/)
  assert.match(main, /media\.setVisible\(true\)/)
  assert.match(main, /!com\.viberific\.flix\.car\.FlixCarService\.carScreenOpen\(\)\) web\.pauseTimers\(\)/)
  assert.match(main, /web\.resumeTimers\(\)/)
  assert.match(screen, /web\.resumeTimers\(\);/)
  // The screen is kept on while an episode plays, not whenever the app is open.
  assert.doesNotMatch(main, /addFlags\(WindowManager\.LayoutParams\.FLAG_KEEP_SCREEN_ON\)/)
  assert.match(media, /keepScreenOn\(!"paused"\.equals\(st\)\);/)
})

test('backups and device moves leave the WebView\'s sign-in behind', () => {
  assert.match(manifest, /android:fullBackupContent="@xml\/backup_rules"/)
  assert.match(manifest, /android:dataExtractionRules="@xml\/data_extraction_rules"/)
  const backup = read('android/app/src/main/res/xml/backup_rules.xml')
  const extraction = read('android/app/src/main/res/xml/data_extraction_rules.xml')
  assert.match(backup, /<exclude domain="root" path="app_webview" \/>/)
  assert.equal(extraction.match(/<exclude domain="root" path="app_webview" \/>/g)?.length, 2)
})
