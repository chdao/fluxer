# Desktop client and self-hosted instances

This fork adds three build-time knobs so desktop builds target a self-hosted
Fluxer instance instead of the official servers. The shell only needs the
instance URL: every endpoint (API, gateway, media, CDN) is discovered from the
instance's own `/.well-known/fluxer` document.

## Build time (esbuild defines in `scripts/build.mjs`)

- `FLUXER_DEFAULT_APP_URL` — instance URL the shell loads by default and trusts
  as its app origin (`DesktopConfig.getAppUrl` / `getCustomAppUrl`). Empty
  keeps the official channel default.
- `FLUXER_DISABLE_UPDATES=true` — turns the auto-updater off (`Updater.ts`
  reports updates as externally managed). Required for fork builds: there is no
  fork update feed, and the official one would replace the build.

## Runtime (any build, including official)

- `--fluxer-app-url <url>` — one-shot override for this launch (upstream).
- `FLUXER_APP_URL=<url>` — same override via the environment (fork addition).

## Channel

`BUILD_CHANNEL` (`stable` or `canary`) only changes branding, app ids, the
profile directory and the official default URL / update feed. Fork builds use
`stable`, giving the plain "Fluxer" product name and `~/.config/fluxer`.

## CI

`.forgejo/workflows/build-desktop.yaml` builds a Linux x64 AppImage and a
Windows x64 Velopack Setup.exe + portable zip on Forgejo Actions. Inputs:
`channel`, `default_app_url`, `disable_updates`, `skip_windows`, `skip_linux`.
Toolchain follows upstream `.github/workflows/build-desktop.yaml`
(Node 26, pnpm 11.27, Rust 1.98.1, Ubuntu 22.04 for the GLIBC 2.35 baseline).
