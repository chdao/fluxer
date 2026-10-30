# Desktop client and self-hosted instances

This fork builds the desktop shell for a self-hosted Fluxer instance
(https://fluxer.forked.io) with features upstream does not ship yet (the
soundboard). Upstream's shell already speaks to any instance: it loads a
renderer bundled into the app (`fluxer://` local app protocol), discovers the
instance's endpoints from its `/.well-known/fluxer` document and trusts the
origins that document declares. The fork only adds a few build-time knobs.

## Where the renderer comes from

`pnpm build` (`scripts/build.mjs`) runs `pnpm --filter fluxer_app build:desktop`
and copies `fluxer_app/dist` into `dist/renderer`, so the shell bundles the
renderer of **this tree**. Upstream release builds set `FLUXER_MODULES=1`
instead, which lets the shell replace the bundled renderer with the modules
published by the official update server; a fork build must never do that, or
the fork's renderer changes disappear on the next launch.

## Build-time knobs (esbuild defines in `scripts/build.mjs`)

- `FLUXER_DEFAULT_INSTANCE=<url>`: the instance the login screen starts on
  (`desktopRuntimeInitialInput`), instead of an empty instance picker. "Choose a
  different instance" still works. It is also the origin the one-time legacy
  login harvest reads, so a profile that ran the old remote-URL fork build keeps
  its logins. Replaces the old fork's `FLUXER_DEFAULT_APP_URL`, which the build
  now rejects.
- `FLUXER_UPDATE_BASE_URL=<url>`: the self-hosted update feed the shell updates
  itself from (see below). Refused together with `FLUXER_MODULES`; ignored (and
  recorded empty) when updates are disabled.
- `FLUXER_DISABLE_UPDATES=true`: never update anything. Implies upstream's
  offline build (`FLUXER_OFFLINE=1`: no updater IPC, the renderer skips its
  update checks), refuses `FLUXER_MODULES`, and resolves the shell update plan
  to "cannot update" (`ShellUpdateCapability.ts`), so an AppImage never
  self-replaces and the menu/tray check never offers an update.

A production `stable`/`canary` build with a bundled renderer must set one of
the two (the build refuses otherwise), so a fork build never asks the official
update server (`pkgs.fluxer.com`) for anything. All of them are recorded in
`dist/build-info.json` (`updateBaseUrl`, `updatesDisabled`, `offlineBuild`,
`modulesEnabled`, `defaultInstance`).

## Auto-update from the self-hosted feed

The feed is a flat directory: the assets of the Forgejo release with the fixed
tag `desktop-latest` (title "Desktop auto-update feed (not a release)", marked
pre-release so it is never shown as the latest release). CI uses
`FLUXER_UPDATE_BASE_URL=https://git.forked.io/charles/fluxer/releases/download/desktop-latest`.

| File | Read by |
| --- | --- |
| `releases.win.json` | Velopack `UpdateManager(feed)` (Windows Setup.exe installs): fetched as `<feed>/releases.win.json?localVersion=…`, then `<feed>/<FileName>` |
| `fluxer_desktop-<version>-full.nupkg` | Velopack download (size + SHA256 checked); full packages only, no deltas |
| `latest-linux-x64.json` | AppImage updater: `{"version", "pub_date", "files": {"appimage": {"url", "sha256"}}}`; `url` points at the AppImage of the `desktop-<version>` release (same origin as the feed is required), `sha256` is verified before the swap |
| `latest-win32-x64.json` | Manual update check of the portable zip (links to the `desktop-<version>` Setup.exe/zip) |

Without the module system nothing upstream arms the shell updater, so
`src/main/FeedShellUpdate.ts` does it from the main process with upstream's
pieces (DesktopUpdateGate/Poll, ShellSelfUpdate, the renderer's update button,
tray entry and Help → Check for updates dialog):

- the feed is checked right after startup and every ~90 s;
- a newer version is downloaded in the background immediately (AppImage: staged
  next to the installed file and sha256-verified; Windows: Velopack package);
- the app then shows upstream's "update available" button / tray entry;
  clicking it installs the download and restarts into the new version;
- if nobody clicks, the update is installed anyway: the AppImage file is
  swapped in place when the app quits (next launch runs the new version), and
  Velopack applies a downloaded package when the app next starts.

Self-updating needs a Windows Setup.exe install or an AppImage run from a
writable directory (e.g. `~/Applications/Fluxer.AppImage`); a portable zip or a
read-only AppImage only gets the manual "new version, download it" prompt
(linking to the releases page).

Versions are CalVer `YYYY.MDD.HHMMSS` without leading zeros (`2026.1030.82700`,
`2026.1031.512` for 00:05:12), compared as semver by both updaters.

### Moving from a build with updates disabled

Builds made with `FLUXER_DISABLE_UPDATES=true` (all releases up to
`desktop-2026.1030.82700`) contain no updater, so the first build with the feed
has to be installed by hand once: on Windows run its
`Fluxer-<version>-win-x64-Setup.exe` (it upgrades the existing install in place,
same package id, profile kept); on Linux replace the AppImage with the new one
(`~/Applications/Fluxer.AppImage`, keep the name and make it executable). Every
later build arrives on its own.

### Publishing (CI)

The Windows job also attaches `releases.win.json` and the full nupkg to
`desktop-<version>`. When the Linux job and the Windows job (or a skipped
Windows job) succeeded, the `publish-feed` job runs
`.forgejo/scripts/publish-update-feed.py <version>`, which copies the build into
`desktop-latest` (creating it on first use), in this order:

1. Windows: upload the nupkg (verified against `releases.win.json`), swap
   `releases.win.json` in (upload as `.next`, delete the old one, rename), swap
   `latest-win32-x64.json` in, then delete nupkgs the new feed no longer lists.
2. Linux: write `latest-linux-x64.json` from `SHA256SUMS.linux-x64.txt` and swap
   it in.

A platform whose feed already serves a newer version is left alone.
`FEED_DRY_RUN=1` (with `FEED_DRY_RUN_DIR=<dir>`, `GITHUB_API_URL`,
`GITHUB_REPOSITORY`, `FLUXER_UPDATE_BASE_URL`) only prints what it would publish.

The old fork's runtime override (`FLUXER_APP_URL`, `--fluxer-app-url`) is gone:
upstream only accepts `--fluxer-instance` in development builds, and the login
screen's instance picker covers switching instances.

## Channel

`BUILD_CHANNEL` (`stable` or `canary`) only changes branding, app ids and the
profile directory. Fork builds use `stable`: product name "Fluxer", profile
`~/.config/fluxer` (Linux AppImage).

## Building

Linux packages must be built on Ubuntu 22.04 (electron-builder enforces a
GLIBC 2.35 baseline). `.forgejo/scripts/build-linux.sh` does everything; locally:

```sh
docker run --rm -v "$PWD:/work" -w /work \
  -e SKIP_SYSTEM_DEPS=1 -e BUILD_CHANNEL=stable \
  -e FLUXER_DEFAULT_INSTANCE=https://fluxer.forked.io \
  -e FLUXER_UPDATE_BASE_URL=https://git.forked.io/charles/fluxer/releases/download/desktop-latest \
  -e FLUXER_DISABLE_UPDATES=false \
  fluxer-desktop-build:u2204-deps bash .forgejo/scripts/build-linux.sh
```

(The image bakes `FLUXER_DISABLE_UPDATES=true` into its environment, so pass
`false` explicitly for an updating build; use `true` and no feed for a build that
never updates.)

Output: `fluxer_desktop/dist-electron/Fluxer-<BUILD_VERSION>-linux-x86_64.AppImage`.
Wipe Rust `target/` directories built on another distro first.

## CI

`.forgejo/workflows/build-desktop.yaml` (manual dispatch) builds a Linux x64
AppImage and a Windows x64 Velopack Setup.exe + portable zip and attaches them
to a `desktop-<version>` Forgejo release, then publishes the update feed (see
above). Inputs: `channel`, `default_instance`, `update_base_url` (default: the
`desktop-latest` feed of this repo), `disable_updates` (default `false`; `true`
builds without an updater and skips the feed), `skip_windows`, `skip_linux`. Toolchain follows upstream
`.github/workflows/build-desktop.yaml` (Node 26, pnpm 11.27, Rust 1.98.1 with
the wasm32 target, clang for the renderer's wasm crates).

fluxer_app's build scripts are POSIX-only, so (like upstream's "shared assets")
the renderer is built once in the Linux job, attached to the release as
`renderer-<version>.tar.gz`, and the Windows job bundles it with
`pnpm build --use-shared-renderer`. The Linux job therefore also runs when only
Windows is requested (`skip_linux=true` just skips the AppImage).
