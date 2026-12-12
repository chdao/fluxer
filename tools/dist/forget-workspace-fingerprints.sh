#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Usage: forget-workspace-fingerprints.sh <target-dir>
#
# For image builds whose cargo target directory is a BuildKit cache mount. Cargo decides whether a
# workspace (path) crate is fresh by comparing its sources' modification times with the fingerprint
# it recorded at the last build. Sources in an image build carry whatever mtime the build context
# gave them: the Forgejo build workflow pins every checked-out file to 2000-01-01 (for pnpm's sake),
# so they are older than any fingerprint in the cache and cargo calls every workspace crate fresh,
# however its sources changed (CI run 72 shipped the previous commit's media proxy that way). Clock
# steps or an older checkout built after a newer one do the same.
#
# This deletes the cached fingerprints of every workspace package, so each one in the build graph is
# compiled again from the sources at hand (and its build script run again), while registry crates,
# which cargo fingerprints by version, stay cached. Nothing depends on mtimes or clocks.
set -eu

target="${1:?usage: forget-workspace-fingerprints.sh <target-dir>}"
if [ -n "${FLUXER_TOOLCHAIN:-}" ]; then
    export RUSTUP_HOME="$FLUXER_TOOLCHAIN/rustup" CARGO_HOME="$FLUXER_TOOLCHAIN/cargo"
    export PATH="$FLUXER_TOOLCHAIN/bin:$CARGO_HOME/bin:$PATH"
fi

# `cargo metadata --no-deps` reads the workspace manifests only (no resolution, no network). A package
# object starts with its name and version; dependency and target objects never do.
names="$(cargo metadata --no-deps --format-version 1 --offline \
    | grep -o '{"name":"[^"]*","version":"' \
    | sed 's/^{"name":"\([^"]*\)".*/\1/')"
for required in fluxer_common fluxer-media-proxy; do
    printf '%s\n' "$names" | grep -qx "$required" || {
        echo "forget-workspace-fingerprints: $required is not among the workspace packages read from cargo metadata" >&2
        exit 1
    }
done

forgotten=0
if [ -d "$target" ]; then
    for name in $names; do
        # Old layout: <target>/<profile>/.fingerprint/<package>-<hash>. Newer cargo (the build-dir
        # layout of the pinned toolchain) keeps it in <target>/<profile>/build/<package>/<hash>/fingerprint.
        # Both again under <target>/<triple>/ when cross-building.
        for dir in "$target"/*/.fingerprint/"$name"-* "$target"/*/*/.fingerprint/"$name"-* \
            "$target"/*/build/"$name"/*/fingerprint "$target"/*/*/build/"$name"/*/fingerprint; do
            [ -d "$dir" ] || continue
            rm -rf "$dir"
            forgotten=$((forgotten + 1))
        done
    done
fi
echo "forget-workspace-fingerprints: forgot $forgotten cached fingerprints of $(printf '%s\n' "$names" | wc -l) workspace packages in $target"
