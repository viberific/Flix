# How a merge reaches Umbrel and the phone

Merging to `main` is the whole release. Nobody has to bump a version, tag anything or edit the app store by hand.

1. **Release** (`.github/workflows/release.yml`) runs on every push to `main`. Umbrel and Play only offer a version
   they have not seen, so if `package.json`'s version is already published (as a git tag `v<version>` or a ghcr image),
   it bumps the patch number and commits `Release <version>` to `main`. It then tags the commit `v<version>` and starts
   the two builds below on that tag. Release runs one at a time, so two quick merges never get the same version.
2. **Container** (`docker.yml`) builds `ghcr.io/viberific/flix:<version>`. Once the image exists, it moves the Umbrel
   app-store package (`blofstedt-flix/` in `blofstedt/Autora`) to it: `version` in `umbrel-app.yml` and
   `docker-compose.yml`, the image tag, and `releaseNotes` (taken from this release's commit subjects). Umbrel's app
   store then shows the update.
3. **Android** (`android.yml`) attaches the sideload APK to the GitHub release (TVs and sideloaded phones update
   themselves from there), and uploads the Play bundle to the internal testing track. The Play app checks Play each time
   it is opened and installs a newer release straight away (`PlayUpdates.java`); Play's own background auto-update
   covers the times it is not opened.

## Secrets (repository Settings → Secrets and variables → Actions)

| Secret | Needed for | Without it |
| --- | --- | --- |
| `AUTORA_TOKEN` | Step 2's app-store bump. A fine-grained personal access token with **Contents: Read and write** on `blofstedt/Autora` only. | The image is published but Umbrel is not told about it; the run shows a warning. |
| `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`ANDROID_KEY_PASSWORD`) | Signing the APK and the Play bundle. | No Play bundle at all; the APK is debug-signed. |
| `PLAY_SERVICE_ACCOUNT_JSON` | Step 3's Play upload. See [play-internal-testing.md](play-internal-testing.md), step 4. | Nothing reaches Play; the run shows a warning. |

`AUTORA_REPO` (a repository *variable*, not a secret) points the app-store bump at another repository; the default is
`blofstedt/Autora`.

## On the phone

- The app must be the one installed from Play (internal testing), signed in to Play with the tester account.
- Play Store → profile picture → **Settings → Network preferences → Auto-update apps**: *Over any network* (or Wi-Fi
  only), and on Flix's Play Store page, ⋮ → **Enable auto update** stays ticked.
- Opening Flix shows Play's update screen when a newer release is on the track; it installs and reopens Flix. A new
  upload can take a few minutes to show up on Play's side.

## Starting a build by hand

Actions → **Release** → *Run workflow* releases `main` again if it has changes since the last tag. Running
**Build and publish container image** or **Build Android / TV app** directly on a branch only builds; on a `v<version>`
tag it publishes.
