#!/usr/bin/env bash
# Build the Linux x64 AppImage the same way upstream CI does
# (.github/workflows/build-desktop.yaml, tools/ci desktop steps) on Ubuntu
# 22.04: upstream's electron-builder afterPack hook enforces a GLIBC 2.35
# baseline on every shipped ELF, so a newer distro fails the pack. Installs
# Node 26, Rust and pnpm itself. Used by the Forgejo workflow (container
# ubuntu:22.04) and for local builds via docker.
#
# Env: VERSION (CalVer), BUILD_CHANNEL (stable|canary), FLUXER_DEFAULT_APP_URL,
#      FLUXER_DISABLE_UPDATES, optional SKIP_SYSTEM_DEPS=1.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
: "${VERSION:?set VERSION}"
: "${BUILD_CHANNEL:=stable}"
: "${FLUXER_DISABLE_UPDATES:=true}"
export BUILD_CHANNEL FLUXER_DISABLE_UPDATES ELECTRON_ARCH=x64 DEBIAN_FRONTEND=noninteractive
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

step "node $NODE_VERSION"
if ! command -v node >/dev/null 2>&1 || [ "$(node --version)" != "v$NODE_VERSION" ]; then
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" | tar -xJ -C /usr/local --strip-components=1
fi
node --version; npm --version

step "rust $RUST_TOOLCHAIN"
if ! command -v cargo >/dev/null 2>&1 || ! rustc --version | grep -q "$RUST_TOOLCHAIN"; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain "$RUST_TOOLCHAIN" --profile minimal >/dev/null
fi
export PATH="$HOME/.cargo/bin:$PATH"; rustc --version

step "pnpm $PNPM_VERSION"
npm install --global "pnpm@$PNPM_VERSION" >/dev/null; pnpm --version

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
step "version $VERSION + channel $BUILD_CHANNEL"
pnpm version "$VERSION" --no-git-tag-version --allow-same-version
cargo run --locked --quiet --manifest-path ../tools/ci/Cargo.toml -- build-desktop --step set_build_channel

step "build electron main (FLUXER_DEFAULT_APP_URL=${FLUXER_DEFAULT_APP_URL:-<official>} FLUXER_DISABLE_UPDATES=$FLUXER_DISABLE_UPDATES)"
NODE_ENV=production FLUXER_DESKTOP_PRODUCTION=true pnpm build

step "electron-builder AppImage"
pnpm exec electron-builder --config electron-builder.config.cjs --linux AppImage --x64

step "artifacts"
cd dist-electron && ls -la *.AppImage && sha256sum *.AppImage | tee SHA256SUMS.linux-x64.txt
