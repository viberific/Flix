# The dependency manifest without the version number. Every release bumps "version" in package.json and
# package-lock.json, and copying them as they are invalidated the npm layer below on every release, so the box
# re-downloaded all of node_modules for an update that changed no dependency. This stage writes both files with the
# version blanked; the copy below then only changes when the dependencies do. (The real package.json, which the
# server reads its version from, arrives with the rest of the source.)
FROM node:24-trixie-slim AS manifest
WORKDIR /m
COPY package.json package-lock.json ./
RUN node -e '\
const fs = require("node:fs"); \
for (const f of ["package.json", "package-lock.json"]) { \
  const j = JSON.parse(fs.readFileSync(f, "utf8")); \
  j.version = "0.0.0"; \
  if (j.packages && j.packages[""]) j.packages[""].version = "0.0.0"; \
  fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n"); \
}'

# Flix — one container: the app, qBittorrent-nox (BTN only allows whitelisted
# clients, and Flix talks to it at 127.0.0.1:8080) and ffmpeg for the
# remux/transcode HLS pipeline. All three share this filesystem, so the
# download path qBittorrent writes is the path Flix streams from.
FROM node:24-trixie-slim

# ffmpeg/ffprobe: probe and remux/transcode to HLS.
# qbittorrent-nox: the torrent engine.
# tini: PID 1, reaps orphans and hands SIGTERM to the entrypoint, which stops node and
# then qBittorrent cleanly (see the end of docker/entrypoint.sh).
# oneVPL's GPU implementation is separate from its dispatcher and depends on
# libva plus Intel's iHD media driver. Debian packages it as libmfx-gen1.2.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg qbittorrent-nox tini \
 && if [ "$(dpkg --print-architecture)" = amd64 ]; then \
      apt-get install -y --no-install-recommends intel-media-va-driver libvpl2 libmfx-gen1.2 \
      && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q h264_qsv; \
    fi \
 && test -x /usr/bin/tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first so code changes rebuild fast. Only the runtime ones: tsx (which
# runs the TypeScript) is a dependency for that reason, and the test-only packages
# (TypeScript itself, playwright-core, webtorrent and the rest, about 93 MB) stay out.
COPY --from=manifest /m/package.json /m/package-lock.json ./
# npm writes the install time into every file it creates, so this layer's bytes
# differed on every build even when package-lock.json had not changed. Docker
# could not reuse it, and every release re-downloaded the whole ~95 MB layer --
# which is a quarter of an hour on a slow link to ghcr. The contents are already
# reproducible (checked: two installs, identical file hashes); only the
# timestamps are not, so pinning them to one fixed date makes the layer
# byte-identical between builds and lets later releases pull just the source.
# npm's download cache and its timestamped logs (~40 MB in /root/.npm) are removed in
# the same step, so they never become part of the layer either.
RUN npm ci --omit=dev --no-audit --no-fund \
 && rm -rf /root/.npm \
 && find /app/node_modules -exec touch -h -d @1735689600 {} +

COPY . .

# Defaults; /data/.env (sourced by the entrypoint) overrides any of them.
ENV NODE_ENV=production \
    DATA_DIR=/data \
    DOWNLOAD_DIR=/downloads \
    PORT=8096 \
    UV_THREADPOOL_SIZE=16

COPY docker/entrypoint.sh /entrypoint.sh
COPY docker/qb-config.mjs /qb-config.mjs
COPY docker/verify-qsv.sh /usr/local/bin/verify-qsv
RUN chmod +x /entrypoint.sh /usr/local/bin/verify-qsv

# /data: the sqlite db, qBittorrent's config and the .env with the keys.
# /downloads: the media. Both persist across app updates via APP_DATA_DIR.
VOLUME /data /downloads
EXPOSE 8096

ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
