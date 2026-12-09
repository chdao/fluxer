# Pull request (prepared, not opened)

Base: `main` of `charles/fluxer` on git.forked.io. Head: `feat-preset-banners`, **after it is rebased
onto the synced `main`** (see "Before merging"). Not to be merged by an agent; merging and deploying
are Charles's.

## Title

feat(presets): preset name banners (server half)

## Body

The server half of preset name banners (charles/fluxer-native, "Preset name banners"; spec
`docs/superpowers/specs/2026-12-08-flaxative-preset-banners-design.md`, plan
`docs/superpowers/plans/2026-12-08-flaxative-preset-banners.md` in that repository).

A member picks one of twenty built-in name banners (gradients, patterns, plain tones) per
community, and Flaxative draws it behind the name from a recipe it ships. The server stores and sends
only a code, next to `flag`: no picture, no upload, no media proxy, no table, no job kind, no route,
no event, no DDL.

### What changes

- **Constants and limits:** `PRESET_BANNER_CODES` (twenty codes, in order), `PRESET_BANNER_CODE_PATTERN`
  (`^[a-z][a-z0-9_]{1,15}$`), `isPresetBannerCode`; the limit key `feature_preset_banners` (user
  scope, Features, a toggle, default 1).
- **Schemas:** `preset` on `MemberCosmeticsUpdateRequest` (code, `null` clears, absent keeps);
  `cosmetics.preset` on member payloads (only when set and allowed); `preset` and `preset_displayed`
  on `MyGuildCosmeticsResponse`; `features.preset_banners` in discovery.
- **Wearing:** the column `guild_members.preset_banner`; `MISSING_PERMISSIONS` when the limit is off
  for the user (taking it off always works). **One of flag and preset** in the one function that
  builds the member row (`chosenColumns`): a preset code clears the flag, a flag code clears the
  preset, both codes in one request are refused with `INVALID_FORM_BODY` on `preset` before
  anything is written, `null` clears only its own field.
- **Moderator reset:** no new field; `nameplate: true` and the empty body also take the preset off
  (audit change `preset`), so released clients' "Reset banner and font" already clears it.
- **"Use in all communities" and the standing choice:** the job carries only a mark
  (`preset: true`; the code stays in the request's record), and `user_cosmetics_defaults.preset`
  applies the choice to communities joined later where neither a flag nor a preset is worn.
- **Capability:** `preset_banners` in the API's `enabled_gateway_features` (last) and in
  `disabled_gateway_features` when off for everyone; the Erlang gateway's opt-in list (see below).
- **Fixtures** for the client: `packages/constants/fixtures/preset_banners/` (vendored byte for byte
  by Flaxative).
- **Docs and notes:** `fluxer_docs` (member cosmetics "Preset banners", guild members, instance,
  gateway events); regenerated `openapi.json` and `openapi-admin.json` (rexctl's generated client
  does not change: no operation it includes reaches the changed schemas); the "preset banners"
  section of `.forgejo/SYNC-NOTES.md`; `.forgejo/DEPLOY-preset-banners.md`.

A request without `preset` behaves as before except for one row: a flag save clears a stored preset.
A member without a preset is serialised byte for byte as before.

### Before merging: rebase onto the synced `main`

This branch was cut from the pre-sync `main` (`f8cc1930e`), whose gateway is Erlang. Upstream has
rewritten the gateway in Gleam, and the fork is syncing with it (`sync-upstream-2026-12-08`). The
fork's gateway features are being ported to Gleam on `feat-gateway-gleam`, which has `preset_banners`
in its opt-in list from its first commit. So once the sync and the port have merged into `main`,
**rebase this branch onto that `main`** and **drop its Erlang gateway change** at the rebase
(`fluxer_gateway/src/session/session_ready_dispatch.erl` and
`fluxer_gateway/test/preset_banners_features_tests.erl`); the port's
`fork/preset_banners_test.gleam` checks READY against this branch's fixtures. Regenerate the two
OpenAPI documents after the rebase rather than resolving them by hand.

### Deploy

`.forgejo/DEPLOY-preset-banners.md`: api (with the worker) and a gateway that has the name; all five
images under the pinned tag. **No database step:** the Postgres key-value backend adds the fields
`guild_members.preset_banner` and `user_cosmetics_defaults.preset` to existing rows on first write.
No manifest change, no secret, no environment variable.

### Checks

Full `fluxer_api` vitest suite (the only failures are 3 known environment-dependent files untouched
by this branch), the `@fluxer/constants`, `@fluxer/schema` and `@fluxer/limits` tests, `tsc` in the
API and the packages, `eslint`, `biome` (no finding in a touched file), `astro check`,
`openapi:generate` and `openapi:validate`. Not run in the final pass: the gateway eunit and
rexctl's `go test` / `gen-adminapi.sh` (no network on the build machine); the gateway eunit passed
in task 1. Details at the end of the deploy notes.

### Review focus

- A flag save when no preset is worn: response and stored row identical to `main`, apart from
  `preset_banner: null`.
- The one-of rule across a save, "everywhere", its job and the standing choice.
- `feature_preset_banners` at 0: for one user and for everyone (refuse, hide, unadvertise).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
