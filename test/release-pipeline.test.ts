// How a merge reaches Umbrel and the devices (.github/workflows, Dockerfile, docker/). None of it can run here -- it
// needs GitHub Actions, Docker and the secrets -- so these hold the shape of its fixes: only a tested commit is released,
// a refused push fails unless main moved, the Android app is rebuilt only when android/ changed, no secret reaches a
// pull request's run or a step that does not use it, the image carries runtime packages only, qBittorrent is stopped
// cleanly, and the example .env cannot move the database into the image.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const release = read('.github/workflows/release.yml')
const tests = read('.github/workflows/test.yml')
const android = read('.github/workflows/android.yml')
const docker = read('.github/workflows/docker.yml')
const dockerfile = read('Dockerfile')
const entrypoint = read('docker/entrypoint.sh')
const pkg = JSON.parse(read('package.json'))

/** The steps of a workflow as blocks of text, each starting at its "- " line. */
const steps = (yml: string) => yml.split(/\n(?=      - )/).slice(1)

test('a release starts only from a passing test run of a push to main, on the commit that was tested', () => {
  assert.match(release, /workflow_run:\s*\n\s*workflows: \[Tests\]\s*\n\s*types: \[completed\]\s*\n\s*branches: \[main\]/)
  assert.doesNotMatch(release, /^\s*push:/m)
  assert.match(release, /github\.event\.workflow_run\.conclusion == 'success'/)
  assert.match(release, /github\.event\.workflow_run\.event == 'push'/)
  assert.match(release, /ref: \$\{\{ github\.event\.workflow_run\.head_sha \|\| 'main' \}\}/)
  assert.match(tests, /^name: Tests$/m)
})

test('the unit job runs every test file, and the e2e job only the ones it skips', () => {
  assert.equal(pkg.scripts['test:unit'], 'node --import tsx --test --test-concurrency=1 test/*.test.ts')
  assert.match(tests, /run: npm run test:unit/)
  assert.match(tests, /grep -lE 'CHROMIUM_PATH\|qbittorrent-nox' test\/\*\.test\.ts/)
  // Every file the e2e job picks really is one that skips itself without those tools.
  for (const f of readdirSync(new URL('../test/', import.meta.url)).filter((n) => n.endsWith('.test.ts'))) {
    const body = read(`test/${f}`)
    if (/CHROMIUM_PATH|qbittorrent-nox/.test(body) && f !== 'release-pipeline.test.ts') assert.match(body, /skip|if \(!executablePath\) return/, f)
  }
})

test('a refused release push fails unless main really moved', () => {
  assert.match(release, /git fetch -q origin main\s*\n\s*if \[ "\$\(git rev-parse FETCH_HEAD\)" != "\$head" \]; then/)
  assert.match(release, /echo "::error::GitHub refused the release push although main is still at \$head\./)
})

test('the Android app is built only when android/ changed since the last Android release', () => {
  assert.match(release, /git diff --quiet "refs\/tags\/\$last" "\$TAG" -- android\//)
  assert.match(release, /gh workflow run docker\.yml --ref "\$TAG"/)
})

test('no secret reaches a pull request run, and each secret only the step that uses it', () => {
  for (const [name, yml] of [['android', android], ['docker', docker]] as const) {
    const jobs = yml.slice(yml.indexOf('\njobs:\n') + 6).split(/\n(?=  [a-z][\w-]*:\n)/)
    for (const job of jobs) {
      const head = job.slice(0, job.indexOf('\n    steps:'))
      assert.doesNotMatch(head, /secrets\./, `${name}: no secret in a job-level env`)
      for (const step of steps(job)) {
        if (!/secrets\.(?!GITHUB_TOKEN)/.test(step)) continue
        // A step that holds a secret runs only on a release tag: its own condition or its job's says so.
        assert.match(step + head, /startsWith\(github\.ref, 'refs\/tags\/v'\)|steps\.key\.outputs\.signed == 'true'/, `${name}: ${step.split('\n')[0]}`)
      }
    }
  }
  assert.match(android, /publish:\s*\n\s*needs: build\s*\n\s*if: startsWith\(github\.ref, 'refs\/tags\/v'\)/)
  assert.match(android, /build:[\s\S]*?permissions:\s*\n\s*contents: read/)
})

test('the APK goes on the GitHub release before Play, and a Play refusal is only a warning', () => {
  const attach = android.indexOf('name: Attach to the release'), play = android.indexOf('name: Upload to Google Play')
  assert.ok(attach > 0 && play > attach)
  assert.match(android.slice(play, android.indexOf('\n\n', play)), /continue-on-error: true/)
})

test('pull requests build amd64 only and cancel superseded runs; releases cache in the registry', () => {
  assert.match(docker, /platforms: \$\{\{ github\.event_name == 'pull_request' && 'linux\/amd64' \|\| 'linux\/amd64,linux\/arm64' \}\}/)
  assert.match(docker, /type=registry,ref=ghcr\.io\/viberific\/flix:buildcache/)
  for (const yml of [docker, android, tests]) assert.match(yml, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/)
  assert.match(android, /gradle -p android --no-daemon assembleSideloadRelease bundlePlayRelease/)
})

test('the image installs runtime packages only, from a manifest without the version', () => {
  assert.equal(pkg.dependencies.tsx !== undefined, true)
  assert.equal(pkg.devDependencies.tsx, undefined)
  assert.match(dockerfile, /FROM node:24-trixie-slim AS manifest/)
  assert.match(dockerfile, /COPY --from=manifest \/m\/package\.json \/m\/package-lock\.json \.\//)
  assert.match(dockerfile, /RUN npm ci --omit=dev --no-audit --no-fund \\\n \&\& rm -rf \/root\/\.npm/)
  const lock = JSON.parse(read('package-lock.json'))
  assert.equal(lock.packages['node_modules/tsx'].dev, undefined)
})

test('qBittorrent is stopped and waited for when the container stops', () => {
  assert.doesNotMatch(entrypoint, /^exec node/m)
  assert.match(entrypoint, /trap shutdown TERM INT/)
  assert.match(entrypoint, /shutdown\(\) \{\s*trap - TERM INT\s*kill -TERM "\$NODE_PID" 2>\/dev\/null \|\| true\s*stop_qb\s*\}/)
})

test('the example .env does not set DATA_DIR, and the entrypoint keeps a relative one on the volume', () => {
  assert.doesNotMatch(read('.env.example'), /^DATA_DIR=/m)
  assert.match(entrypoint, /case "\$\{DATA_DIR:-\/data\}" in\s*\n\s*\/\*\) ;;/)
})
