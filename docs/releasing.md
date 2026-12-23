# How a merge reaches Umbrel and the phone

Merging to `main` is the whole release. Nobody has to bump a version, tag anything or edit the app store by hand.

0. **Tests** (`.github/workflows/test.yml`) run on every push to `main` (and on every pull request). The unit job runs
   every file in `test/`; the tests that need qBittorrent or a browser skip themselves there and run in the e2e job,
   which is not required to pass yet. A merge whose tests fail is not released.
1. **Release** (`.github/workflows/release.yml`) runs when the tests for a push to `main` have passed, on exactly the
   commit that was tested. Umbrel and Play only offer a version
   they have not seen, so if `package.json`'s version is already published (as a git tag `v<version>` or a ghcr image),
   it bumps the patch number and commits `Release <version>` to `main`. When something under `android/` changed since
   the last Android release, it also raises the app's own version in that commit (step 3). It then tags the commit
   `v<version>` and starts the builds below on that tag. Release runs one at a time, so two quick merges never get the same version. If GitHub
   refuses its push while `main` has not moved (for example a protected `main`), the run fails and says so.
2. **Container** (`docker.yml`) builds `ghcr.io/viberific/flix:<version>`. Once the image exists, it moves the Umbrel
   app-store package (`blofstedt-flix/` in `viberific/Autora`) to it: `version` in `umbrel-app.yml` and
   `docker-compose.yml`, the image tag, and `releaseNotes` (taken from this release's commit subjects). Umbrel's app
   store then shows the update.
3. **Android** (`android.yml`) runs only when something under `android/` changed since the last Android release (the
   newest GitHub release): the app is a shell around the server's web app, so a server-only merge needs no new app,
   and TVs are not reinstalled for nothing. It attaches the sideload APK to a GitHub release for the tag (TVs and
   sideloaded phones update themselves from the newest one), then uploads the Play bundle to the internal testing
   track; a Play refusal is a warning and never holds the APK back. A server-only release therefore has a tag but no
   GitHub release.

   The app has a version of its own, apart from the server's: `android/version.properties` (`versionName`, shown in
   Settings and on Play, and `versionCode`, which devices compare). Release raises both in its commit when `android/`
   changed: `versionCode` goes above the newest one released (read from that release's `update.json`), so it only ever
   grows, which Play requires and the sideloaded app's update check (`Updater.java`, which installs a higher
   `versionCode` only) relies on. Nobody edits the file by hand. The GitHub release is still named after the server's
   tag it was built from (`v<version>`), and holds `flix-<app version>.apk` and `update.json`; a build whose
   `versionCode` is not above the newest release's stops before it publishes anything.

   The release build is shrunk (R8, `minifyEnabled` and `shrinkResources`); `android/app/proguard-rules.pro` keeps what
   is called by name from outside the Java code. A pull request that touches `android/` builds the same minified
   release (debug-signed) and reads the APK back to check that those names survived, so a broken rule fails the pull
   request instead of a TV. The Play app checks Play each time
   it is opened and installs a newer release straight away (`PlayUpdates.java`); Play's own background auto-update
   covers the times it is not opened. The sideloaded app checks the newest GitHub release when it is opened
   (`Updater.java`). In both, saying no to an update only puts it off: it is asked again every time the app is opened,
   with no episode open, until it is installed (`UpdateAsk.java`).

## Secrets (repository Settings → Secrets and variables → Actions)

Each secret is given only to the step that uses it, and only on a release tag: pull requests (whose own build code
runs in these jobs) get none, and build the APK debug-signed.

| Secret | Needed for | Without it |
| --- | --- | --- |
| `AUTORA_TOKEN` | Step 2's app-store bump. A fine-grained personal access token with **Contents: Read and write** on `viberific/Autora` only. | The image is published but Umbrel is not told about it; the run shows a warning. |
| `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`ANDROID_KEY_PASSWORD`) | Signing the APK and the Play bundle. | No Play bundle at all; the APK is debug-signed. |
| `PLAY_SERVICE_ACCOUNT_JSON` | Step 3's Play upload. See [play-internal-testing.md](play-internal-testing.md), step 4. | Nothing reaches Play; the run shows a warning. |

`AUTORA_REPO` (a repository *variable*, not a secret) points the app-store bump at another repository; the default is
`viberific/Autora`.

## On the phone

- The app must be the one installed from Play (internal testing), signed in to Play with the tester account.
- Play Store → profile picture → **Settings → Network preferences → Auto-update apps**: *Over any network* (or Wi-Fi
  only), and on Flix's Play Store page, ⋮ → **Enable auto update** stays ticked.
- Opening Flix shows Play's update screen when a newer release is on the track; it installs and reopens Flix. A new
  upload can take a few minutes to show up on Play's side.

## Starting a build by hand

Actions → **Release** → *Run workflow* releases `main` again if it has changes since the last tag, without waiting for
the tests. Running
**Build and publish container image** or **Build Android / TV app** directly on a branch only builds; on a `v<version>`
tag it publishes.
