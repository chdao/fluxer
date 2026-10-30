# Desktop client and self-hosted instances

This fork builds the desktop shell for a self-hosted Fluxer instance
(https://fluxer.forked.io) with features upstream does not ship yet (the
soundboard). Upstream's shell already speaks to any instance: it loads a
renderer bundled into the app (`fluxer://` local app protocol), discovers the
instance's endpoints from its `/.well-known/fluxer` document and trusts the
origins that document declares. The fork only adds two build-time knobs.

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
- `FLUXER_DISABLE_UPDATES=true`: never update anything. Implies upstream's
  offline build (`FLUXER_OFFLINE=1`: no updater IPC, the renderer skips its
  update checks), refuses `FLUXER_MODULES`, and resolves the shell update plan
  to "cannot update" (`ShellUpdateCapability.ts`), so an AppImage never
  self-replaces with an official build and the menu/tray check never offers one.

Both are recorded in `dist/build-info.json`.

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
  -e FLUXER_DEFAULT_INSTANCE=https://fluxer.forked.io -e FLUXER_DISABLE_UPDATES=true \
  fluxer-desktop-build:u2204-deps bash .forgejo/scripts/build-linux.sh
```

Output: `fluxer_desktop/dist-electron/Fluxer-<BUILD_VERSION>-linux-x86_64.AppImage`.
Wipe Rust `target/` directories built on another distro first.

## CI

`.forgejo/workflows/build-desktop.yaml` (manual dispatch) builds a Linux x64
AppImage and a Windows x64 Velopack Setup.exe + portable zip and attaches them
to a `desktop-<version>` Forgejo release. Inputs: `channel`, `default_instance`,
`disable_updates`, `skip_windows`, `skip_linux`. Toolchain follows upstream
`.github/workflows/build-desktop.yaml` (Node 26, pnpm 11.27, Rust 1.98.1 with
the wasm32 target, clang for the renderer's wasm crates).

fluxer_app's build scripts are POSIX-only, so (like upstream's "shared assets")
the renderer is built once in the Linux job, attached to the release as
`renderer-<version>.tar.gz`, and the Windows job bundles it with
`pnpm build --use-shared-renderer`. The Linux job therefore also runs when only
Windows is requested (`skip_linux=true` just skips the AppImage).
