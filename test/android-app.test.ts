// The Android app (android/) cannot be built or run here: there is no Android SDK, TV or car. These hold the shape of
// its fixes, so a later edit cannot quietly undo one: the car screen stays covered until the car says it is parked; only
// the server's own pages stay in the WebView and reach its bridges; the self-update asks once every time the app is opened, never
// in a loop, and never closes an episode; the native player takes audio focus, survives an overlay and lets go in the background; the media
// session is off while the app is out of sight; the sign-in is not carried by backups; the bridges reach only the
// server's main frame; and the release build is shrunk, with its own version that only grows.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const src = 'android/app/src/main/java/com/viberific/flix/'
const main = read(src + 'MainActivity.java')
const native = read(src + 'NativeVideo.java')
const media = read(src + 'FlixMedia.java')
const updater = read(src + 'Updater.java')
const updateAsk = read(src + 'UpdateAsk.java')
const playUpdates = read('android/app/src/play/java/com/viberific/flix/PlayUpdates.java')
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

test('the self-update never installs, or asks, over an open episode', () => {
  assert.match(updater, /UpdateAsk\.again\(\);\s*if \(watching\) return;\s*long now/)
  assert.match(updater, /if \(watching\) \{ UpdateAsk\.again\(\); return; \} \/\/ an episode was opened while this looked/)
  assert.match(updater, /if \(watching\) \{\s*pi\.abandonSession\(id\);\s*UpdateAsk\.again\(\);/)
  assert.match(updater, /if \(confirm == null \|\| watching \|\| !UpdateAsk\.onScreen\(\)\) \{\s*abandon\(/)
  assert.match(playUpdates, /if \(!resume && \(!opened \|\| Updater\.watching\)\) return;/)
  assert.match(media, /Updater\.watching = true;/)
  assert.match(media, /private void idle\(\) \{\s*Updater\.watching = false;/)
})

test('a no to an update holds nothing back; Android refusing it does', () => {
  // A waiting update is looked at on every opening, whatever the time since the last look.
  assert.match(updater, /if \(busy \|\| !UpdateAsk\.take\(\)\) return;\s*if \(!waiting && now - lastCheck < EVERY_MS\) return;/)
  // The user's no leaves before anything is recorded; a failed verification has the same status and does not.
  const verdict = updater.slice(updater.indexOf('public static class Result'))
  const no = verdict.indexOf('if (status == PackageInstaller.STATUS_FAILURE_ABORTED && !said.contains("INSTALL_FAILED_VERIFICATION")) return;')
  assert.ok(no > 0 && no < verdict.indexOf('failed(c, code, said);'))
  assert.match(updater, /if \(recentlyFailed\(a, remote\)\) return;/)
  assert.match(updater, /RETRY_MS = 6 \* 60 \* 60 \* 1000;/)
  // Neither the permission screen (once per version) nor Play's update (once in half an hour) rations the question any more.
  assert.doesNotMatch(updater, /KEY_ASKED_CODE/)
  assert.doesNotMatch(playUpdates, /EVERY_MS/)
  // An unanswered prompt left behind makes way for the new one.
  assert.match(updater, /for \(PackageInstaller\.SessionInfo old : pi\.getMySessions\(\)\) abandon\(pi, old\.getSessionId\(\)\);/)
  assert.match(updater, /FLAG_ACTIVITY_NEW_TASK \| Intent\.FLAG_ACTIVITY_CLEAR_TASK/)
})

test('every screen that asks is marked as one before it opens, and the activity reports its openings', () => {
  assert.match(updater, /UpdateAsk\.asked\(UpdateAsk\.PERMISSION\);\s*try \{\s*a\.startActivity\(new Intent\(Settings\.ACTION_MANAGE_UNKNOWN_APP_SOURCES/)
  assert.match(updater, /UpdateAsk\.asked\(UpdateAsk\.INSTALL\);\s*try \{[^}]*c\.startActivity\(confirm/)
  assert.match(playUpdates, /UpdateAsk\.asked\(UpdateAsk\.INSTALL\);\s*try \{\s*m\.startUpdateFlowForResult/)
  assert.match(updater, /if \(UpdateAsk\.resumed\(\) == UpdateAsk\.PERMISSION && canInstall\(a\)\) UpdateAsk\.again\(\);/)
  assert.match(main, /UpdateAsk\.created\(state == null \? UpdateAsk\.NOTHING : state\.getInt\(KEY_ASKING, UpdateAsk\.NOTHING\)\);/)
  assert.match(main, /out\.putInt\(KEY_ASKING, UpdateAsk\.asking\(\)\);/)
  assert.match(main, /super\.onNewIntent\(intent\);\s*UpdateAsk\.launched\(\);/)
  assert.match(main, /isStarted = true;\s*UpdateAsk\.started\(\);/)
  assert.match(main, /UpdateAsk\.stopped\(\);\s*super\.onStop\(\);/)
})

// UpdateAsk has no Android in it, so it can really be run where there is a JDK (GitHub's runners have one).
const javac = spawnSync('javac', ['-version']).status === 0
test('an update is asked about once every time the app is opened, and a no never brings it straight back', { skip: !javac && 'no JDK here' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'flix-ask-'))
  try {
    // Plays one line of lifecycle events, with an update waiting all along and Updater's part in "resume": look if this
    // opening has not been used yet, and put up the prompt.
    writeFileSync(join(dir, 'Play.java'), `package com.viberific.flix;
public class Play {
  public static void main(String[] lines) {
    for (String line : lines) {
      StringBuilder out = new StringBuilder();
      UpdateAsk.stopped(); UpdateAsk.take(); UpdateAsk.resumed(); UpdateAsk.stopped();
      for (String e : line.split(" ")) switch (e) {
        case "create": UpdateAsk.created(UpdateAsk.NOTHING); break;
        case "recreate": UpdateAsk.created(UpdateAsk.asking()); break;
        case "start": UpdateAsk.started(); break;
        case "intent": UpdateAsk.launched(); break;
        case "stop": UpdateAsk.stopped(); break;
        case "allowed": if (UpdateAsk.resumed() == UpdateAsk.PERMISSION) UpdateAsk.again(); // and on as a resume
        case "resume": case "resume-permission":
          UpdateAsk.resumed();
          if (UpdateAsk.take()) { out.append("ask "); UpdateAsk.asked(e.equals("resume-permission") ? UpdateAsk.PERMISSION : UpdateAsk.INSTALL); }
          else out.append("- ");
          break;
        default: throw new IllegalArgumentException(e);
      }
      System.out.println(out.toString().trim());
    }
  }
}
`)
    const built = spawnSync('javac', ['-d', dir, fileURLToPath(new URL(`../${src}UpdateAsk.java`, import.meta.url)), join(dir, 'Play.java')], { encoding: 'utf8' })
    assert.equal(built.status, 0, built.stderr)
    const cases: [string, string, string][] = [
      ['first start', 'create start resume', 'ask'],
      ['no to a prompt drawn over the app: only a resume follows', 'create start resume resume resume', 'ask - -'],
      ['no to a full-screen prompt: the app was out of sight behind it', 'create start resume stop start resume', 'ask -'],
      ['no, then Home and back, three times over', 'create start resume resume stop start resume resume stop start resume resume', 'ask - ask - ask -'],
      ['the same from the launcher (Android 10 and later)', 'create start resume resume stop start intent resume resume', 'ask - ask -'],
      ['the same from the launcher (up to Android 9)', 'create start resume resume stop intent start resume resume', 'ask - ask -'],
      ['Home pressed on the prompt, then opened from the launcher', 'create start resume stop start intent resume resume', 'ask ask -'],
      ['and up to Android 9', 'create start resume stop intent start resume resume', 'ask ask -'],
      ['a voice request while the app is in front is not an opening', 'create start resume resume intent resume', 'ask - -'],
      ['Back out of the permission screen without allowing it', 'create start resume-permission stop start resume-permission resume', 'ask - -'],
      ['allowed there: the update goes on at once', 'create start resume-permission stop start allowed resume', 'ask ask -'],
      ['the system closed the app behind the question', 'create start resume-permission stop recreate start resume', 'ask -'],
      ['and it was opened from the launcher again', 'create start resume stop recreate start intent resume', 'ask ask'],
      ['closed for good, then started again', 'create start resume resume stop create start resume', 'ask - ask'],
    ]
    const ran = spawnSync('java', ['-cp', dir, 'com.viberific.flix.Play', ...cases.map((c) => c[1])], { encoding: 'utf8' })
    assert.equal(ran.status, 0, ran.stderr)
    const got = ran.stdout.trimEnd().split('\n')
    cases.forEach(([name, , want], i) => assert.equal(got[i], want, name))
  } finally { rmSync(dir, { recursive: true, force: true }) }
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
