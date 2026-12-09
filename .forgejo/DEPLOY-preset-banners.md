# Deploying preset banners (server half)

For Charles to run himself. Nothing here has been run by an agent: no branch pushed, no pull
request opened, no image built or pushed, no manifest changed in `~/projects/fluxer`, no `kubectl`
command run, and no request sent to `fluxer.forked.io`.

What ships: the server half of "Preset name banners" (charles/fluxer-native, spec
`docs/superpowers/specs/2026-12-08-flaxative-preset-banners-design.md`, plan
`docs/superpowers/plans/2026-12-08-flaxative-preset-banners.md`), branch `presets-rebased` of
`charles/fluxer`: the preset commits of `feat-preset-banners` (cut from the pre-sync `main` at
`f8cc1930e`) replayed onto `sync-upstream-2026-12-08` (`7e445947a`, the upstream sync plus the
fork's Gleam gateway port). A member picks one of twenty built-in name banners
(gradients, patterns, plain tones) and Flaxative draws it behind the name from a recipe it ships. It
is **not a picture**: the server stores and sends only a code (`ocean`, `borealis`, ...; the list is
`PRESET_BANNER_CODES` in `packages/constants/src/CosmeticsConstants.ts`). Nothing is uploaded,
converted or served by the media proxy.

A preset never changes which name banner is reported (`nameplate`): a client that does not know
presets draws the picture banner, or none, exactly as today. A member wears at most one of a flag
banner and a preset: a preset code takes the flag off, a flag code takes the preset off, and both
codes in one request are refused (`INVALID_FORM_BODY` on `preset`). So a released Flaxative that
saves a flag takes a stored preset off, which is what its user asked for.

Docs: `fluxer_docs` pages "Member cosmetics" (section "Preset banners", `preset` on the update
object, the reset, "Get my guild cosmetics"), "Guild members" (`cosmetics.preset`), "Instance"
(`features.preset_banners`, `feature_preset_banners`) and the gateway events page (READY's
`preset_banners`). Upstream-sync checklist: the "preset banners" section of `.forgejo/SYNC-NOTES.md`.
Shared fixtures for the client: `packages/constants/fixtures/preset_banners/`.

**Smaller than flag banners:** no table, no new job kind, no route, no event, no DDL, no manifest
patch, no environment variable, no secret, no new outbound host, no trait, no admin clear field, no
community switch. One limit key, `feature_preset_banners`, on by default: nothing to set to turn the
feature on.

## It deploys with the upstream sync and the Gleam gateway

This branch sits on top of `sync-upstream-2026-12-08`, so it ships **together with** the upstream
sync and the fork's Gleam gateway port: deploy it with (or after) that sync, following
`.forgejo/DEPLOY-upstream-2026-12-08.md` and `.forgejo/DEPLOY-gateway-gleam.md` (gateway strategy
`Recreate`, one gateway replica, and the rest of their check-by-eye list). It cannot go onto the
pre-sync Erlang deployment on its own; the old pre-sync branch `feat-preset-banners` is kept only
for reference.

The rebase is done:

- The Erlang gateway change is gone with the Erlang gateway:
  `fluxer_gateway/src/session/session_ready_dispatch.erl` (the `preset_banners` entry of
  `opt_in_gateway_features/0`) and `fluxer_gateway/test/preset_banners_features_tests.erl` no longer
  exist. The Gleam gateway lists `preset_banners` last among its opt-ins
  (`fluxer_gateway/src/fluxer_gateway/fork/gateway_features.gleam`, from the port), so READY lists
  it as soon as the API names it.
- In their place one Gleam test, `fluxer_gateway/test/fluxer_gateway/fork/preset_banners_test.gleam`,
  reads `packages/constants/fixtures/preset_banners/`: READY's `gateway_features` with
  `preset_banners` last, and `cosmetics.preset` passing through a member unchanged.
- API, packages, fixtures and docs are kept as they were, on top of upstream's code; both OpenAPI
  documents were regenerated on the rebased tree, not merged by hand.

## What changes, per image

| Image | Changes | Needed? |
| --- | --- | --- |
| api (also runs the worker) | the column `guild_members.preset_banner` (text); the standing choice's field `user_cosmetics_defaults.preset`; `preset` on `PUT /guilds/{g}/members/@me/cosmetics` and `PUT /users/@me/cosmetics/everywhere` (same per-user limits as the other fields); the one-of rule with `flag` in the row builder; `preset` and `preset_displayed` on `GET /guilds/{g}/members/@me/cosmetics`; `cosmetics.preset` in member payloads; the moderator reset's `nameplate: true` and empty body also take the preset off (audit change `preset`); the limit key `feature_preset_banners`; `features.preset_banners` in discovery, `preset_banners` in the session data's `enabled_gateway_features` (and in `disabled_gateway_features` when off for everyone). Worker: the "use everywhere" job carries the mark `preset: true` (the code stays in the request's Valkey record) | yes |
| gateway | READY lists `preset_banners` in `gateway_features` only when the API's session data opts in and does not disable it (the gateway keeps a fixed list of opt-in names, so a new name needs a gateway that has it). That is the Gleam gateway of the sync plus the port, which already has the name; this branch adds only its Gleam test (`fork/preset_banners_test.gleam`), no gateway code. `cosmetics.preset` passes through unchanged | yes, a gateway that has the name |
| admin | only the regenerated `openapi-admin.json` (the Limits page lists the new key from the API's metadata); no new control | rolls with the tag |
| media-proxy | nothing | no behaviour change |
| app-proxy-self-hosted | nothing | no behaviour change |

`scripts/pin-images.sh` pins every image in its `FORK_IMAGES` list (api, gateway, media-proxy,
app-proxy-self-hosted, admin) to the one tag you give it, so **all five images must exist under
that tag**: dispatch `build-images.yaml` with an empty `images` input (all five).

## 0. Images (done by the orchestrator or by you, not by an agent)

Dispatch `build-images.yaml` on `presets-rebased` (`workflow_dispatch`, empty `images`) and record
the tag and the digests here. The moving `:soundboard` tag is pushed only from `refs/heads/main`, so
a branch build leaves it alone.

| Image | Tag | Digest |
| --- | --- | --- |
| api | | |
| gateway | | |
| media-proxy | | |
| app-proxy-self-hosted | | |
| admin | | |

Below, `TAG` is that tag.

## 1. Merge (or deploy the branch tag)

Either merge `presets-rebased` (with the sync under it) into `main` on `charles/fluxer` (a push to `main`
builds again and moves `:soundboard`; deploy that new `main` tag then), or deploy the branch tag from
step 0 as it is.

## 2. Back up

```sh
cd ~/projects/fluxer
STAMP=$(date +%Y%m%d-%H%M)
cp -a k8s k8s.bak-$STAMP-pre-preset-banners
umask 077   # the dump holds every account: readable by you only
kubectl -n fluxer exec deploy/postgres -- pg_dump -U fluxer -Fc fluxer \
  > backups/fluxer-pg-$STAMP-pre-preset-banners.dump
```

Nothing in this release rewrites existing data; the dump is only for a rollback that misbehaves.
Nothing is written to the media bucket.

## 3. Pin and apply

```sh
cd ~/projects/fluxer
scripts/pin-images.sh "$TAG"
diff -ru k8s.bak-$STAMP-pre-preset-banners k8s   # only the fork image lines should change
kubectl apply -f k8s/50-core.yaml
for d in api worker gateway media-proxy app-proxy admin; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

- Do **not** use `scripts/apply.sh`: it runs `scripts/gen-secrets.sh`, which regenerates secrets.
  This release adds **no DDL, no secret, no config variable, no manifest change and no new outbound
  host**.
- Clients: the gateway restart closes every websocket; clients reconnect by themselves, and voice
  calls in progress drop and must be rejoined.

### Order, and every mixed-version pair

`kubectl apply` rolls every deployment at once, and every pair below is tolerated. If you roll by
hand, roll in this order: **worker, then api (all pods), then gateway, then admin** (media-proxy
and app-proxy any time). A new gateway advertises `preset_banners` only once a new API opts in.

**Avoid moderator resets until the api rollout has finished** (every api pod on the new tag): an old
api pod's `nameplate: true` reset leaves a preset on.

| While these run together | What happens | Why it is fine |
| --- | --- | --- |
| new client, server without the feature | no section, nothing sent | today's client |
| old client, new server | never sends `preset`; ignores it in payloads; its flag save clears a stored preset (the one-of rule); its moderator reset (`nameplate: true` or `{}`) clears presets with the banner | the old client never showed presets; its flag save does what its user asked |
| new API, old gateway (one without the name) | READY does not list `preset_banners` | new clients offer nothing over that connection |
| old API, new gateway | the session data has no opt-in, so READY does not list it | no client is told about a field the API lacks |
| old and new API pods side by side | an old pod ignores `preset` in a save (its schema strips the unknown key: 200, nothing written) and builds payloads without it; an old pod's flag save leaves a stored preset, so a row can hold both until the member next saves; payloads then show the flag only (a new pod sends no preset next to a flag, an old pod sends no preset at all), and the stored preset stays until that next save; an old pod's moderator reset leaves the preset on | visible only while it rolls, and only to clients whose current READY listed `preset_banners` (which takes a new API pod behind a gateway that has the name). The column survives old writes (the key-value backend merges a row's columns) |
| new API, old worker | a "use everywhere" job carrying the mark `preset: true` loses it on the old worker: the other fields of the request are applied, the preset is not (a preset-only request writes nothing) | a lost "everywhere" is visible; pressing again works |
| old API, new worker | the old API queues no preset mark | nothing new is asked of old code |

## 4. Database and Valkey

Production runs the **Postgres key-value backend** (`FLUXER_DATABASE_BACKEND=postgres`): **no
schema step and no DDL**. Two fields are added to rows that exist:

- **`guild_members.preset_banner`** (text, the code): the first preset save adds it to that member's
  row; rows written before read as no preset.
- **`user_cosmetics_defaults.preset`** (text, the code): the standing choice that "Use in all
  communities" keeps and applies to communities joined later; added on the first "everywhere" with a
  preset. Rows written before read as no preset.

No new table, no blob, no index, no new statement. The "everywhere" request record in Valkey
(`cosmetics:everywhere:<user id>`, 24 h) gains `presetValue`, as it holds `flagValue`.

## 5. Check the feature

Only once every `rollout status` has reported `successfully rolled out`.

1. **Limits page** (admin panel): "Preset Banners" (`feature_preset_banners`, category Features) is
   listed, on.
2. **Discovery:**

   ```sh
   curl -s https://fluxer.forked.io/.well-known/fluxer | python3 -c 'import json,sys;print(json.load(sys.stdin)["features"].get("preset_banners"))'
   ```

   prints `True`.
3. **READY:** a Flaxative build with the client half shows "Built-in banners" in the name style
   picker; it does so only when this connection's READY listed `preset_banners`.
4. **Wear:** with the client half, put on `ocean` in a test community and look from a second
   account: the row shows the preset. Put on a flag: the preset goes, the flag shows. Put the preset
   back: the flag goes.
5. **Refusals:** a save with `preset: "OCEAN"` (or `"nope"`) answers 400 `INVALID_FORM_BODY` on
   `preset`; a save with both `flag: "CA"` and `preset: "ocean"` answers the same.
6. **Logs never pair a user with a code:** `kubectl -n fluxer logs deploy/api --since=30m | grep -E '"ocean"|preset_banner'`
   (and the same for `deploy/worker`) shows no line with a user id.

## 6. Turning it off

- **For everyone:** set `feature_preset_banners` to **0 in every limit rule that mentions it**,
  including the stock `premium` rule if your instance has one (rules with filters only ever raise a
  value). Then saves with a preset answer `MISSING_PERMISSIONS` (taking one off still works), member
  payloads the API builds from then on carry no preset, discovery says
  `features.preset_banners: false` and READY leaves `preset_banners` out of `gateway_features`.
  Choices stay stored; turning it back on shows them again. `feature_member_cosmetics` at 0 turns
  presets off too.

  **No member update is sent for a limit change, and the gateway keeps the members it holds**, as
  for flag banners (see `.forgejo/DEPLOY-flag-banners.md`, section 6): clients holding a member, and
  new connections too (their READY, member chunks and lazy lists), keep getting that member's preset
  until the member next changes or the gateway restarts. To apply it at once, restart the gateway
  (`kubectl -n fluxer rollout restart deployment gateway`; every websocket reconnects and voice calls
  drop).
- **For one user:** a limit rule with a filter for them that sets `feature_preset_banners` to 0.
  There is no trait and no admin clear field for presets: the rule also hides their preset in
  payloads built from then on (with the gateway caveat above).
- **For one community:** there is no community switch. Moderators can take one member's preset off
  with the reset (`nameplate: true`, "Reset banner and font" in released clients).

## 7. Rollback

Re-pin the previous tag (`scripts/pin-images.sh <old tag>`, or copy the step 2 backup's yaml back)
and `kubectl apply -f k8s/50-core.yaml`. Nothing is needed beforehand. Then:

- **Old API:** member payloads lose every preset; `preset` in saves is ignored; discovery and READY
  stop offering the feature, so new clients stop sending it. The columns `preset_banner` and
  `user_cosmetics_defaults.preset` survive the old code's writes (the key-value backend merges a
  row's columns). An old flag save does not clear a stored preset, so a member who wears a flag after
  the rollback holds both after rolling forward: the payload shows the flag only, and the stored
  preset stays until their next save.
- **Old worker:** a queued "everywhere" job loses its preset mark (the rest applies).
- **Roll forward** shows every stored choice again. No data step either way.

Restore the step 2 dump only if the old code misbehaves on rows the new code wrote (not expected).

## 8. Afterwards: the GitHub copy

Bring the GitHub copy `chdao/fluxer` up to date by the usual history rewrite (noreply addresses), as
its own step, once the branch is merged into the fork's `main`. **Never push the Forgejo branch there
as it is**: its commits carry real e-mail addresses.

## Notes

- **Account deletion** needs nothing new: the preset is a column of the member row, and the deletion
  removes each membership. The standing choice row goes with the user's other cosmetics defaults.
- **Logs:** no log line names a preset code with a user. The "use everywhere" job payload (logged by
  the worker service when a job cannot be queued) carries only `preset: true`; the code stays in the
  request's Valkey record. Guild audit entries (`MEMBER_UPDATE` with key `preset`) record the code, as
  they record banner ids.
- **Who pays:** about 20 bytes on a wearer's member payload; one more field on rows that are read
  anyway; no job, no storage, no media.

## Checks run on `presets-rebased` (by the agent, after the rebase)

On the preset commits replayed onto `sync-upstream-2026-12-08` (`7e445947a`), no services, Node 22:

- `TZ=UTC vitest run` of the whole `fluxer_api`: 732 of 734 files pass; the 2 failing files
  (`worker/tasks/HarvestUserData.test.ts`, `worker/tests/ThreadMaintenanceSweeps.test.ts`) are the
  environment failure noted below (Node 22 lacks `fs.promises.mkdtempDisposable`). Every cosmetics,
  instance, preset, flag, nameplate and discovery test passes, and `rpc/tests/GatewayPortContract.test.ts`.
- `typecheck` and `build` of `fluxer_api`; `@fluxer/constants`, `@fluxer/schema` and `@fluxer/limits`
  tests; `biome check` on every touched file; `astro check` in `fluxer_docs`.
- `pnpm openapi:generate` on the rebased tree (both documents regenerated, not merged by hand);
  rexctl `scripts/gen-adminapi.sh` and `go test ./...` in `golang:1.27` with a throwaway module cache:
  no file changed.
- Gateway, in the toolchain image: `gleam format --check src test`, and
  `FLUXER_TEST_ONLY=fluxer_gateway/fork/,docs/wire_epoch scripts/gleam.sh test` (153 passed, the new
  `fork/preset_banners_test.gleam` included).
- The gateway port's contract fixture `packages/constants/fixtures/gateway_port/session_answer_features.json`
  now has `preset_banners` last in both cases' API answer and READY list (READY lists nine features),
  and `scenario_end_to_end_test.gleam` counts nine.

## Checks run on the pre-sync branch `feat-preset-banners` (by the agent, before this note)

On `feat-preset-banners` (`251290550`, tasks 1 to 3) with this note's commit (no services;
in-memory harness; Node 22):

- Review fixes (the commit after this note's): `TZ=UTC vitest run src/api/cosmetics` (30 files, 415
  tests, the new `a_row_with_both_a_flag_and_a_preset_sends_the_flag_only` included), `typecheck` and
  `build` of `fluxer_api`, `biome` on the touched files.
- `fluxer_api` full vitest suite: 709 of 712 files pass; the 3 failing files
  (`stripe/tests/StripeUtils.test.ts`, `worker/tasks/HarvestUserData.test.ts`,
  `worker/tests/ThreadMaintenanceSweeps.test.ts`, 25 tests) are the same environment failures as on
  earlier branches (Node 22 lacks `fs.promises.mkdtempDisposable`; date-dependent Stripe helpers),
  and this branch touches none of their code. Every cosmetics, instance and preset test passes,
  `PresetBannersOpenApi.test.ts` included.
- `@fluxer/constants`, `@fluxer/schema` and `@fluxer/limits` tests; `tsc --noEmit` in `fluxer_api`,
  `packages/constants`, `packages/schema`, `packages/limits` and `packages/openapi`; `astro check` in
  `fluxer_docs`; `eslint . --max-warnings 0`; `biome ci` (its two findings,
  `NameplateStillsBackfill.ts` and `fixtures/game_icons/validate_activities_response.json`, are in
  files this branch does not touch); `pnpm openapi:generate` and `pnpm openapi:validate`.
- No non-ASCII character in any line this branch adds under `fluxer_api/src` and `packages/*/src`.
- rexctl: the admin document's changes (the limit key enum of `LimitConfigGetResponse`, `preset` on
  `MemberCosmeticsResponse`) are in schemas none of the operations in
  `internal/adminapi/oapi-codegen.yaml` reach, so `internal/adminapi/gen.go` does not change;
  `configschema.json` and `shipped.json` do not change either. In `golang:1.27` (a throwaway module
  cache, nothing installed on the host), `scripts/gen-adminapi.sh`, `go run ./internal/instance/shipped`
  and `go test ./...` all ran clean and left no file changed (checked again with the review-fix commit
  that follows this note's).
- **Not run there:** the gateway eunit (`preset_banners_features_tests`): rebar3 needed its
  dependencies and the machine had no network at the time. It passed in task 1; the Erlang files are
  gone since the rebase, replaced by the Gleam test above.
