#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Build the Linux x64 AppImage of this fork on Ubuntu 22.04: upstream's
# electron-builder afterPack hook enforces a GLIBC 2.35 baseline on every
# shipped ELF, so a newer distro fails the pack. Used by the Forgejo workflow
# (container ubuntu:22.04) and for local builds via docker.
#
# Unlike upstream CI (FLUXER_MODULES=1, renderer later superseded by the
# published modules), this runs a plain `pnpm build`: the renderer is built
# from this tree's fluxer_app and bundled into the shell as an offline
# renderer, so fork features (soundboard) ship with the app.
#
# Env: BUILD_VERSION (CalVer, default: now), BUILD_CHANNEL (stable|canary),
#      FLUXER_DEFAULT_INSTANCE (empty = no preselected instance),
#      FLUXER_UPDATE_BASE_URL (self-hosted update feed, empty = none),
#      FLUXER_DISABLE_UPDATES (default: false with a feed, true without),
#      optional SKIP_SYSTEM_DEPS=1,
#      SKIP_APPIMAGE=1 (stop after pnpm build, e.g. to only produce dist/renderer).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [ -z "${BUILD_VERSION:-}" ]; then
  # CalVer YYYY.MDD.HHMMSS without leading zeros (semver), as in the workflow.
  read -r _y _md _hms < <(date -u '+%Y %-m%d %H%M%S')
  _hms=$(printf '%s' "$_hms" | sed 's/^0*//')
  BUILD_VERSION="$_y.$_md.${_hms:-0}"
fi
: "${BUILD_CHANNEL:=stable}"
: "${FLUXER_DEFAULT_INSTANCE:=}"
: "${FLUXER_UPDATE_BASE_URL:=}"
if [ -z "${FLUXER_DISABLE_UPDATES:-}" ]; then
  if [ -n "$FLUXER_UPDATE_BASE_URL" ]; then FLUXER_DISABLE_UPDATES=false; else FLUXER_DISABLE_UPDATES=true; fi
fi
# Renamed knobs (old fork / upstream); build.mjs and electron-builder reject them.
unset VERSION FLUXER_DEFAULT_APP_URL FLUXER_MODULES
export BUILD_VERSION BUILD_CHANNEL FLUXER_DEFAULT_INSTANCE FLUXER_UPDATE_BASE_URL FLUXER_DISABLE_UPDATES ELECTRON_ARCH=x64 DEBIAN_FRONTEND=noninteractive
export RUST_TOOLCHAIN="${RUST_TOOLCHAIN:-1.98.1}" PNPM_VERSION="${PNPM_VERSION:-11.27.0}"

step() { printf '\n::: %s (%s)\n' "$1" "$(date -u +%H:%M:%S)"; }

export NODE_VERSION="${NODE_VERSION:-26.10.0}"
export RUNNER_TEMP="${RUNNER_TEMP:-/tmp}"
if [ "${SKIP_SYSTEM_DEPS:-0}" != "1" ]; then
  step "bootstrap packages"
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    build-essential pkg-config curl ca-certificates git python3 xz-utils sudo file zstd >/dev/null
fi
# The renderer's wasm crates compile C code for wasm32 with clang (tools/ci app_wasm.rs).
if ! command -v clang >/dev/null 2>&1 || ! command -v llvm-ar >/dev/null 2>&1; then
  step "clang + llvm (renderer wasm)"
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends clang llvm lld >/dev/null
fi

step "node $NODE_VERSION"
if ! command -v node >/dev/null 2>&1 || [ "$(node --version)" != "v$NODE_VERSION" ]; then
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" | tar -xJ -C /usr/local --strip-components=1
fi
node --version; npm --version

step "rust $RUST_TOOLCHAIN"
export PATH="$HOME/.cargo/bin:$PATH"
if ! command -v rustup >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain "$RUST_TOOLCHAIN" --profile minimal >/dev/null
fi
rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal --target wasm32-unknown-unknown >/dev/null
rustup default "$RUST_TOOLCHAIN" >/dev/null
rustc --version

step "pnpm $PNPM_VERSION"
if [ "$(pnpm --version 2>/dev/null || true)" != "$PNPM_VERSION" ]; then
  npm install --global "pnpm@$PNPM_VERSION" >/dev/null
fi
pnpm --version

if [ "${SKIP_SYSTEM_DEPS:-0}" != "1" ]; then
  # Upstream's own dependency step (tools/ci desktop.rs install_linux_deps): apt
  # packages, PipeWire 0.3.65 headers and libfido2 1.16.0 built from source into
  # /usr/local, fpm. Same as the GitHub workflow, so the toolchain stays identical.
  step "upstream install_linux_deps (apt, pipewire headers, libfido2 from source)"
  cargo run --locked --quiet --manifest-path "$ROOT/tools/ci/Cargo.toml" -- build-desktop --step install_linux_deps
fi

step "git safety"
git config --global --add safe.directory '*'

cd "$ROOT"
step "pnpm install"
pnpm install --frozen-lockfile 2>&1 | tail -5

cd "$ROOT/fluxer_desktop"
# build.mjs sets the channel (set_build_channel), builds the native addons, the
# renderer (pnpm --filter fluxer_app build:desktop) and the main process.
step "build $BUILD_VERSION ($BUILD_CHANNEL, instance=${FLUXER_DEFAULT_INSTANCE:-<none>}, updates disabled=$FLUXER_DISABLE_UPDATES, feed=${FLUXER_UPDATE_BASE_URL:-<none>})"
NODE_ENV=production FLUXER_DESKTOP_PRODUCTION=true pnpm build
cat dist/build-info.json
if [ "${SKIP_APPIMAGE:-0}" = "1" ]; then
  step "SKIP_APPIMAGE=1, renderer + main built, not packaging"
  exit 0
fi

# Upstream packages Linux with a patched Electron (electron/runtime.json); the
# config refuses stock Electron. Fetch the same archive from upstream's public
# GitHub release, like its build-desktop workflow does with `gh release download`.
step "patched Electron distribution"
if [ -z "${FLUXER_ELECTRON_DIST:-}" ]; then
  FLUXER_ELECTRON_DIST="$RUNNER_TEMP/fluxer-electron-dist"
  read -r release_tag electron_version archive_sha < <(node -e '
    const r = require("./electron/runtime.json");
    console.log(r.releaseTag, r.electronVersion, r.linux.x64.archiveSha256);')
  electron_repo="${FLUXER_ELECTRON_REPO:-fluxerapp/fluxer}"
  base="https://github.com/$electron_repo/releases/download/$release_tag"
  mkdir -p "$FLUXER_ELECTRON_DIST"
  for f in "electron-v$electron_version-linux-x64.zip" "electron-v$electron_version-linux-x64.fluxer.json"; do
    [ -s "$FLUXER_ELECTRON_DIST/$f" ] && continue
    curl -fsSL --retry 3 --retry-delay 5 -o "$FLUXER_ELECTRON_DIST/$f" "$base/$f" && continue
    # GitHub's download endpoint can keep answering 504 for a single asset
    # while its API still serves the same file, so fall back to the API.
    echo "direct download of $f failed, retrying through the GitHub API"
    asset_id=$(curl -fsSL --retry 3 "https://api.github.com/repos/$electron_repo/releases/tags/$release_tag" |
      ASSET="$f" node -e '
        let body = "";
        process.stdin.on("data", (chunk) => (body += chunk)).on("end", () => {
          const asset = JSON.parse(body).assets.find((a) => a.name === process.env.ASSET);
          if (!asset) process.exit(1);
          console.log(asset.id);
        });')
    curl -fsSL --retry 3 -H 'Accept: application/octet-stream' -o "$FLUXER_ELECTRON_DIST/$f" \
      "https://api.github.com/repos/$electron_repo/releases/assets/$asset_id"
  done
  echo "$archive_sha  $FLUXER_ELECTRON_DIST/electron-v$electron_version-linux-x64.zip" | sha256sum -c -
fi
export FLUXER_ELECTRON_DIST

step "electron-builder AppImage"
pnpm exec electron-builder --config electron-builder.config.cjs --linux AppImage --x64

step "artifacts"
cd dist-electron && ls -la ./*.AppImage && sha256sum ./*.AppImage | sed 's# \./# #' | tee SHA256SUMS.linux-x64.txt
