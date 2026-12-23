// The Android app (android/) cannot be built or run here: there is no Android SDK, TV or car. These hold the shape of
// its fixes, so a later edit cannot quietly undo one: the car screen stays covered until the car says it is parked; only
// the server's own pages stay in the WebView and reach its bridges; the self-update neither loops through Settings nor
// closes an episode; the native player takes audio focus, survives an overlay and lets go in the background; the media
// session is off while the app is out of sight; the sign-in is not carried by backups; the bridges reach only the
// server's main frame; and the release build is shrunk, with its own version that only grows.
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
const pageBridge = read(src + 'PageBridge.java')
const shim = read('android/app/src/main/assets/flix-bridge.js')
const nativeJs = read('public/nativevideo.js')
const gradle = read('android/app/build.gradle')
const rules = read('android/app/proguard-rules.pro')
const versionProps = read('android/version.properties')
const releaseYml = read('.github/workflows/release.yml')
const androidYml = read('.github/workflows/android.yml')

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
  assert.match(main, /if \(trust\.keeps\(req\)\) \{ bridge\.syncDuringNavigation\(\); return false; \}\s*openOutside\(req\.getUrl\(\)\);/)
  assert.match(trust, /if \(!req\.isForMainFrame\(\)\) return true;/)
  // Every page call goes through the trusted path, apart from stop(), which can only let go of the player.
  for (const call of ['load', 'play', 'pause']) assert.match(native, new RegExp(`public void ${call}\\([^)]*\\) \\{ fromPage\\(`))
  assert.match(native, /if \(destroyed \|\| !trust\.owns\(web\.getUrl\(\)\)\) return;/)
  for (const call of ['ready', 'state']) assert.match(media, new RegExp(`public void ${call}\\([^)]*\\) \\{\\s*fromPage\\(`))
  assert.match(media, /public void end\(\) \{ fromPage\(this::idle\); \}/)
  assert.match(screen, /if \(!trust\.keeps\(req\)\) return true;/)
  assert.match(screen, /trust\.owns\(web\.getUrl\(\)\)\) setImmersive\(on\)/)
})

test('PageTrust: origins, redirects and the app\'s own load', () => {
  assert.match(trust, /if \(port < 0\) port = scheme\.equals\("https"\) \? 443 : 80;/)
  assert.match(trust, /if \(redirect \|\| appLoad\) \{ origins\.add\(o\); return true; \}/)
  assert.match(main, /trust\.loading\(\);\s*web\.loadUrl\(url\);/)
  assert.match(main, /public void onPageFinished\(WebView view, String url\) \{\s*trust\.loaded\(\);/)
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

test('the bridges are message listeners for the server\'s origins, followed only from its main frame', () => {
  // No bridge is handed to every frame directly any more: PageBridge decides.
  assert.doesNotMatch(main, /addJavascriptInterface/)
  assert.doesNotMatch(screen, /addJavascriptInterface/)
  assert.match(main, /bridge\.add\("FlixNative", nativeVideo\.calls, nativeVideo\);/)
  assert.match(main, /bridge\.add\("FlixMedia", media\.calls, media\);/)
  assert.match(main, /bridge\.sync\(\);/)
  // Ports where the WebView can, injected only into frames of the server's origins, and a message is followed only from
  // the main frame of one of them.
  assert.match(pageBridge, /supported\(WebViewFeature\.WEB_MESSAGE_LISTENER\)/)
  assert.match(pageBridge, /WebViewCompat\.addWebMessageListener\(web, port\(e\.getKey\(\)\), want, listener\(e\.getValue\(\)\)\);/)
  assert.match(pageBridge, /for \(String o : trust\.origins\(\)\) \{ String r = PageTrust\.rule\(o\);/)
  assert.doesNotMatch(pageBridge, /"\*"/, 'never the wildcard rule')
  assert.match(pageBridge, /if \(!isMainFrame \|\| sourceOrigin == null \|\| !trust\.owns\(sourceOrigin\.toString\(\)\)\) return;/)
  // The JavaScript interfaces of before only where there are no listeners (or the WebView refused the rules).
  assert.match(pageBridge, /if \(!ports\) web\.addJavascriptInterface\(legacyInterface, name\);/)
  assert.match(pageBridge, /private void fallBack\(\) \{\s*ports = false;/)
  // The rules follow the origins PageTrust learns (a redirect to PUBLIC_URL), and a page that missed them loads once more.
  assert.match(pageBridge, /if \(want\.equals\(rules\)\) return;/)
  assert.match(pageBridge, /!reloaded\.add\(origin\)/)
  assert.match(trust, /public Set<String> origins\(\)/)
  assert.match(trust, /port\.equals\("80"\)\) \|\| \(origin\.startsWith\("https:\/\/"\) && port\.equals\("443"\)/)
  // The page's calling code is unchanged: each bridge's calls are the same methods as its JavaScript interface.
  for (const m of ['load', 'play', 'pause', 'seek', 'stop']) assert.match(native, new RegExp(`case "${m}": ${m}\\(`))
  assert.match(native, /case "caps": \{\s*Thread t = new Thread\(\(\) -> answer\.send\(caps\(\)\)/)
  for (const m of ['ready', 'state', 'end']) assert.match(media, new RegExp(`case "${m}": ${m}\\(`))
  assert.match(screen, /if \("immersive"\.equals\(m\)\) immersive\(a\.optBoolean\(0, false\)\)/)
})

test('the bridge shim is one piece of code, in the app and in the page, and names every bridge call', () => {
  const block = nativeJs.slice(nativeJs.indexOf('/* bridge-shim */\n') + '/* bridge-shim */\n'.length, nativeJs.indexOf('/* end-bridge-shim */'))
  assert.equal(block, shim, 'public/nativevideo.js carries android/app/src/main/assets/flix-bridge.js unchanged')
  assert.match(shim, /FlixNative: \['load', 'play', 'pause', 'seek', 'stop'\], FlixMedia: \['ready', 'state', 'end'\], FlixCar: \['immersive'\]/)
  assert.match(shim, /if \(!port \|\| w\[name\]\) return/, 'a bridge already there is left alone')
  assert.match(pageBridge, /static String port\(String name\) \{ return "__" \+ name \+ "Port"; \}/)
  assert.match(pageBridge, /script = WebViewCompat\.addDocumentStartJavaScript\(web, shim, want\);/)
  // Run as a plain script (the app injects it outside any module), it turns a port into the object the page calls.
  const sent: string[] = []
  const listeners: ((e: { data: string }) => void)[] = []
  const w: any = { __FlixNativePort: { postMessage: (x: string) => sent.push(x), addEventListener: (_t: string, f: any) => listeners.push(f) }, __FlixCarPort: { postMessage: (x: string) => sent.push(x) } }
  new Function('window', shim)(w)
  assert.equal(w.FlixMedia, undefined, 'no port, no bridge')
  assert.equal(w.FlixNative.caps(), null, 'no codecs until the app answers')
  assert.deepEqual(JSON.parse(sent[0]), { m: 'caps', a: [] })
  let woke = false
  w.FlixNative.whenCaps(() => { woke = true })
  listeners.forEach((f) => f({ data: JSON.stringify({ m: 'caps', r: '{"audio":["ac3"]}' }) }))
  assert.equal(woke, true)
  assert.equal(w.FlixNative.caps(), '{"audio":["ac3"]}')
  w.FlixNative.load('http://box/raw', 12.5, true)
  w.FlixCar.immersive(true)
  assert.deepEqual(sent.slice(1).map((x) => JSON.parse(x)), [{ m: 'load', a: ['http://box/raw', 12.5, true] }, { m: 'immersive', a: [true] }])
})

test('the release build is shrunk, with keep rules for everything called by name, and the pull request check proves it', () => {
  assert.match(gradle, /release \{\s*minifyEnabled true\s*shrinkResources true\s*proguardFiles getDefaultProguardFile\('proguard-android-optimize\.txt'\), 'proguard-rules\.pro'/)
  assert.match(gradle, /implementation 'androidx\.webkit:webkit:1\.\d+\.\d+'/)
  assert.match(rules, /-keepclassmembers class \* \{\s*@android\.webkit\.JavascriptInterface <methods>;\s*\}/)
  assert.match(rules, /-keepattributes RuntimeVisibleAnnotations/)
  assert.match(rules, /-keep class androidx\.car\.app\.\*\* \{ \*; \}/)
  for (const c of ['NativeVideo', 'FlixMedia', 'car.FlixScreen$Bridge']) assert.ok(rules.includes(`-keep class com.viberific.flix.${c} {`), c)
  // A pull request builds that same minified release (no tag condition on the build), then reads the APK back.
  const build = androidYml.slice(androidYml.indexOf('- name: Build the APK and the Play bundle'), androidYml.indexOf('- name: update.json'))
  assert.match(build, /gradle -p android --no-daemon assembleSideloadRelease bundlePlayRelease/)
  assert.doesNotMatch(build.split('\n').slice(0, 3).join('\n'), /if:/)
  assert.match(build, /- name: R8 kept what is called by name/)
  for (const m of ['caps load play pause seek stop', 'ready state end']) assert.ok(build.includes(`for m in ${m}; do method`), m)
  assert.match(build, /method 'com\/viberific\/flix\/car\/FlixScreen\$Bridge' immersive/)
  assert.match(build, /assets\/flix-bridge\.js/)
  assert.match(build, /exit \$fail/)
})

test('the app has its own version, raised only when android/ changed, and its versionCode only grows', () => {
  assert.match(versionProps, /^versionName=\d+\.\d+\.\d+$/m)
  const code = Number(/^versionCode=(\d+)$/m.exec(versionProps)?.[1])
  assert.ok(code >= 100000, 'above every run-number versionCode the earlier builds had')
  assert.doesNotMatch(gradle, /GITHUB_RUN_NUMBER|package\.json/)
  assert.match(gradle, /versionCode\(appVersion\.getProperty\('versionCode'\) as int\)/)
  // release.yml raises it in the release commit, only when android/ changed since the last Android release, above the
  // newest released code; and starts the Android build only then.
  assert.match(releaseYml, /git diff --quiet "refs\/tags\/\$last" HEAD -- android\/; then\s*android=false/)
  assert.match(releaseYml, /next=\$\(\( \(code > released \? code : released\) \+ 1 \)\)/)
  assert.match(releaseYml, /-p update\.json -O -/)
  assert.match(releaseYml, /if \[ -n "\$why" \]; then git commit -qam "Release \$version"/)
  assert.ok(releaseYml.indexOf('android=$android') < releaseYml.indexOf('git tag "v$version"'), 'raised before the tag')
  assert.match(releaseYml, /if \[ "\$ANDROID" = true \]; then\s*gh workflow run android\.yml --ref "\$TAG"/)
  // update.json carries the app's code and name (Updater compares the code), and a code that is not above the newest
  // release's never publishes.
  assert.match(androidYml, /code="\$APP_CODE"/)
  assert.match(androidYml, /\\"versionName\\": \\"\$APP_VERSION\\", \\"apk\\": \\"flix-\$APP_VERSION\.apk\\"/)
  assert.match(androidYml, /if \[ "\$APP_CODE" -le "\$prev" \]; then/)
  assert.match(updater, /long remote = info\.getLong\("versionCode"\);\s*if \(remote <= installedCode\(a\)\)/)
})
