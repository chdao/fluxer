# Deploying the upstream sync of 2026-12-08

For Charles to run himself. Nothing here has been run by an agent: no branch pushed, no pull
request opened, no image built or pushed, no manifest changed in `~/projects/fluxer`, no `kubectl`
command run, and no request sent to `fluxer.forked.io`.

What ships: branch `sync-upstream-2026-12-08` of `charles/fluxer` (local only, in the worktree
`~/src/fluxer-server-wt/sync-upstream`), cut from `main` at `f8cc1930e` with upstream `main`
`05172ea74` (2026-12-08, 495 commits after the last sync's `ee34297dc`) merged in. Upstream API
calver `2026.1208.185402`, so fork image tags become `2026.1208.185402-sb.<sha9>`. Checklist and
conflict notes: the top section of `.forgejo/SYNC-NOTES.md`.

## Read first: the gateway is not ported

Upstream rewrote the gateway in Gleam (#4254). This branch contains upstream's Gleam gateway with
**none** of the fork's gateway work (soundboard, member cosmetics and guild tag events, READY
`gateway_features`, game icon activities, guild tags in partial users, unread counts in READY).
The fork's Erlang diff is kept as `.forgejo/gateway-fork-erlang.patch` for the port.

- **Do not build or deploy this branch's `gateway` image.** Deployed, it would silently switch off
  every fork feature that needs the gateway (Flaxative and the web app would see no soundboard plays,
  no banner/tag updates, no unread counts, no `gateway_features`).
- **Recommended:** port the gateway first, then deploy everything together with these notes.
- **If deploying before the port:** keep the current fork gateway image (`fluxer-gateway:
  2026.1120.185209-sb.7ee00f0f0`, Erlang) running against the new API. Upstream's API-to-gateway
  changes are additions only (stage methods; an older gateway's "Unknown method" becomes "stages
  unavailable"), and no RPC field was removed. This pairing was **not** tested against a live
  gateway: try it on a copy first if you can. Stage channels stay unavailable with it.

The rest of this note assumes the second path (everything new except the gateway). With a ported
gateway, add it to step 3 as for the other fork images.

## What changes, per image

| Image | Changes | Pinned by this deploy? |
| --- | --- | --- |
| api (also runs the worker) | 495 upstream commits: stages, hashed bans and login networks, IP and contact-log retention, exact reaction counts, admin access revocation, many fixes; every fork API feature kept | yes |
| gateway | upstream Gleam rewrite, fork features missing | **no**: stays on `…-sb.7ee00f0f0` |
| media-proxy | upstream ingest speed-ups and fixes; fork game icons and name banners kept | yes |
| app-proxy-self-hosted | the web app at upstream `05172ea74` (stages, new call card, …) with the fork's soundboard UI; CSP built-ins reduced to the natural TTS hosts | yes |
| admin | upstream admin changes (ban pages, admin key revocation, account tab); fork cosmetics pages kept | yes |
| snowflakes, users, gifs, messages, unfurl, push, static | upstream release `fluxer-release@2026.1208.185246` (`b28fa1fec`) | yes, by digest |
| stage-relay (new upstream image) | only needed for stage channels | no: not deployed |

## 0. Images

Merge first (push the branch, PR into `main`, merge): the push to `main` builds the five fork
images. Or push the branch and dispatch the build for four of them (from `~/src/fluxer-native`):

```sh
tools/fj.sh POST /repos/charles/fluxer/actions/workflows/build-images.yaml/dispatches \
  '{"ref":"sync-upstream-2026-12-08","inputs":{"images":"api media-proxy app-proxy-self-hosted admin"}}'
```

`TAG=2026.1208.185402-sb.<sha9 of the built commit>`.

**Do not use `scripts/pin-images.sh "$TAG"`**: it would also move the gateway to this branch's
Gleam image. Pin by hand (step 3). Record the digests once built:

```sh
for i in api media-proxy app-proxy-self-hosted admin; do
  docker buildx imagetools inspect registry.forked.io/charles/fluxer-$i:$TAG | grep -m1 Digest
done
for i in snowflakes users gifs messages unfurl push static; do
  docker buildx imagetools inspect ghcr.io/fluxerapp/fluxer-$i:v1 --format '{{json .Image}}' \
    | python3 -c 'import json,sys;d=json.load(sys.stdin);d=d.get("linux/amd64",d);print(d["config"]["Labels"].get("org.opencontainers.image.revision"))'
  docker buildx imagetools inspect ghcr.io/fluxerapp/fluxer-$i:v1 | grep -m1 Digest
done
```

Each upstream image must report revision `b28fa1fec…` (release `2026.1208.185246`) or a later commit
that does not touch that service. If `v1` has moved past a release you have not reviewed, pin the
`fluxer-<image>:<version>` build of `b28fa1fec` instead.

| Image | Tag / revision | Digest |
| --- | --- | --- |
| api | | |
| media-proxy | | |
| app-proxy-self-hosted | | |
| admin | | |
| snowflakes, users, gifs, messages, unfurl, push, static | | |

## 1. New secret: `FLUXER_ADDRESS_HASH_SECRET` (required)

Upstream #4561 hashes community-ban emails and IPs, approved sign-in networks and the email
blocklist with this key. **The API and worker refuse to start in production without it.** Generate
it once and keep it forever: changing it later makes every community ban match by account only and
asks everyone to approve their sign-in networks again.

1. Add the key to `secrets/fluxer-secrets.env` yourself (for example `openssl rand -hex 32`).
2. Add it to `scripts/gen-secrets.sh` beside `FLUXER_PROFILE_PSEUDONYM_SECRET`: in the list of keys
   it generates when missing (line 42-43) and as a `--from-literal=FLUXER_ADDRESS_HASH_SECRET=…` of
   the `fluxer-secrets` secret (around line 65).
3. Update the `fluxer-secrets` Secret with the new key only (the api, worker and admin read it
   through `envFrom`), without regenerating the others: the usual `kubectl create secret … --dry-run
   =client -o yaml | kubectl apply -f -` from the env file, as `gen-secrets.sh` does once the file
   holds every value.

- Check: `kubectl -n fluxer get secret fluxer-secrets -o jsonpath='{.data}' | python3 -c 'import json,sys;print("FLUXER_ADDRESS_HASH_SECRET" in json.load(sys.stdin))'` prints `True`.

No other new required variable. Checked against `k8s/`:

- admin: upstream no longer defaults `FLUXER_ADMIN_ENDPOINT` to `admin.fluxer.app` (it needs it, or
  `FLUXER_DOMAIN`/`FLUXER_PUBLIC_ORIGIN`); `50-core.yaml` already sets `FLUXER_ADMIN_ENDPOINT`.
- Optional, all with safe defaults: `FLUXER_SESSION_IP_RETENTION_DAYS` (empty or 0: a session keeps
  its sign-in address and country while it exists; set e.g. `30` to clear them from idle sessions
  once a day), `FLUXER_LAST_ACTIVE_IP_RETENTION_DAYS` (default 90, as before),
  `FLUXER_MESSAGES_REACTION_COUNTS` (messages service, `off|recount|serve`, code default),
  `FLUXER_UNFURL_HOST_REWRITES`, `FLUXER_VOICE_STAGE_RELAY_URL` / `_SECRET` (stages only),
  `FLUXER_CSP_EXTRA_CONNECT_SRC` (app-proxy; upstream removed its built-in `*.fluxer.app` hosts,
  which a self-hosted instance did not need).
- Removed upstream (harmless if still set): the operator pass price variables, App Attest and Play
  Integrity settings, `FLUXER_USER_AGENT`.
- No new port, volume or service is required; the new `stage-relay` service is optional.

## 2. Back up

```sh
cd ~/projects/fluxer
STAMP=$(date +%Y%m%d-%H%M)
cp -a k8s k8s.bak-$STAMP-pre-upstream-1208
grep -o 'fluxer-[a-z-]*:[^"@ ]*' k8s/*.yaml | sort -u | tee k8s.bak-$STAMP-pre-upstream-1208/PINNED-TAGS.txt
umask 077
kubectl -n fluxer exec deploy/postgres -- pg_dump -U fluxer -Fc fluxer \
  > backups/fluxer-pg-$STAMP-pre-upstream-1208.dump
```

**This dump matters more than usual**: the new worker deletes data on its first TTL pass (step 5),
and old community-ban emails/IPs stop being used. The dump is the only way back for them.

- Check: `ls -la backups/ | tail -2` shows a dump close in size to the last one, mode `-rw-------`.

## 3. Pin images

```sh
cd ~/projects/fluxer
sed -i -E "s#(image: registry\.forked\.io/charles/fluxer-(api|media-proxy|app-proxy-self-hosted|admin)):[^@\" ]+\$#\1:$TAG#" k8s/50-core.yaml
# upstream images: replace each ghcr.io/fluxerapp/fluxer-<svc>:v1@sha256:<old> with the digest recorded in step 0
diff -ru k8s.bak-$STAMP-pre-upstream-1208 k8s
```

- Check: the diff shows two `fluxer-api` lines (api, worker), one each for media-proxy,
  app-proxy-self-hosted and admin ending in `:$TAG`, the seven upstream digests changed, and the
  **gateway line unchanged** (`…-sb.7ee00f0f0`).

## 4. Apply

Not `scripts/apply.sh` (it regenerates secrets) and not `scripts/upgrade.sh`.

```sh
cd ~/projects/fluxer
kubectl apply -f k8s/40-svc.yaml -f k8s/50-core.yaml
for d in snowflakes users gifs messages unfurl api worker media-proxy push static-proxy app-proxy admin; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

(The gateway is not in the list and does not restart.)
Order if rolling by hand: upstream services first (users and messages before the API that calls
them), then api and worker, then media-proxy, app-proxy, admin.

- Check: no `CrashLoopBackOff`; `kubectl -n fluxer logs deploy/api --since=10m | grep -i 'FLUXER_ADDRESS_HASH_SECRET'`
  prints nothing (a missing secret fails start-up with that name).
- Clients: websockets stay up (gateway untouched). REST calls during the API roll may fail briefly.
  The web app reloads to the new bundle on its next load.

## 5. Database and data retention

Production runs the Postgres key-value backend. **No DDL, no migration to run.** `ensurePostgresKvSchema`
runs at start as before. What changes in the data:

- New logical tables (rows created on first write): `authorized_networks_v1` (hashed approved
  sign-in networks, 90-day TTL), `banned_email_hashes` (hashed email blocklist, one-year TTL),
  `guild_ban_ips` (hashed community-ban IPs, 90-day TTL), `guild_bans_by_email_hash`,
  `blocklist_entries`, `ip_block_exempt_emails`, `gift_codes_by_link_code`, `mention_fanouts`,
  `mention_fanout_audience`, `mention_fanout_guilds` (8/8/3-day TTLs), `message_reaction_counts`,
  `message_reaction_count_state`, `message_reaction_emojis`, `stage_instances`.
- Tables upstream no longer reads (rows stay in the key-value table, untouched):
  `authorized_ips_v2` and `authorized_ip_trust_keys_v1` (**plain IP addresses of approved sign-in
  networks**), `guild_bans_by_email` (plain emails), `recent_mentions_by_guild`,
  `voice_p2p_connection_reports`, `app_attest_keys`, `app_attest_key_lookup`. Existing
  `guild_bans` rows also keep their old plain `ip`/`email` fields in `row_data`. Once you are past the
  rollback window you may delete the orphaned tables' rows by `table_name` (after a fresh dump); the
  new code never needs them.
- **Deleted on the first worker TTL pass** (`PrunePostgresKvTtl`, which applies newly added default
  TTLs to existing rows): `user_contact_change_logs` rows not updated for 90 days (#4566). Not
  reversible except from the step 2 dump.
- Behaviour changes on existing data:
  - **Community bans by email or IP (#4561):** checks now use the hashed tables only. Existing bans
    still block the banned **account**, but their stored email and IP no longer block new accounts
    or addresses; new bans record hashed values, IP parts for 90 days.
  - **Instance IP bans (#4561):** new IP bans always expire (no more permanent IP bans from the
    admin panel). Existing permanent rows are left as they are.
  - **Email blocklist (#4564):** new single-address bans are stored hashed for one year; domain bans
    and existing plain entries keep matching.
  - **Approved sign-in networks (#4371, #4376):** the old `authorized_ips_v2` list is no longer read
    and upstream's one-shot migration task was removed before this sync, so nothing carries the old
    approvals over. With email delivery off (as on this instance, unless that changed), sign-ins
    from a new network are approved automatically: no visible change. With email on, every user
    confirms each network once by email.
  - **Session IPs (#4561):** kept unless `FLUXER_SESSION_IP_RETENTION_DAYS` is set; accounts with the
    legal-hold flag are never cleared.
  - **Explicit-imagery check (#4284):** avatars, profile and guild images are no longer refused when
    the media proxy's classifier flags them, and by Charles's decision (2026-12-08) neither are name
    banners, community or personal. Banners already stored are unaffected; the size, format,
    animation and banned-hash checks and the moderation scan stay.
- Meilisearch, Valkey, NATS, SeaweedFS: nothing to do.

## 6. Checks

1. `curl -s https://fluxer.forked.io/.well-known/fluxer` still lists the fork features
   (`soundboard`, `member_cosmetics`, `game_icons`, `personal_nameplates`, `flag_banners`,
   `guild_tags`, `unread_counts`).
2. Sign in from Flaxative and the web app; play a soundboard sound in a voice channel; change a
   name banner and a community tag; open a community with unread messages (Flaxative shows counts).
   All of these need the old gateway still running (step 3 left it).
3. Admin panel: Users, Bans and the Cosmetics pages open; create and lift a test community ban.
4. `kubectl -n fluxer logs deploy/worker --since=1h | grep -iE 'ttl|expired|error'` shows the TTL pass
   finishing without errors.

### Flaxative and the routes it uses

No route Flaxative calls was removed or changed incompatibly. Upstream removed only
`GET /harvest-downloads/{id}`, `GET /users/@me/harvest/{id}[/download]`,
`DELETE /oauth2/@me/authorizations/{applicationId}` and the operator pass waitlist routes; Flaxative
uses none of them (they appear only in its vendored OpenAPI copy). `/users/@me` gains
`date_of_birth_skippable` (additive). Gateway protocol (old gateway kept): unchanged. With the
Gleam gateway, Flaxative would lose every fork gateway feature (see the top of this note); its
gateway client itself (`v=1`, `zstd-stream`, identify flags) would still connect.

## 7. Rollback

```sh
cd ~/projects/fluxer
cp -a k8s.bak-<stamp>-pre-upstream-1208/*.yaml k8s/
kubectl apply -f k8s/40-svc.yaml -f k8s/50-core.yaml
```

- The old API ignores the new tables and the new secret (leave the secret in place).
- Lost for good without the dump: contact change logs deleted by the TTL pass; community bans
  created while the new code ran keep only their account part for the old code (their email/IP are
  hashed in tables the old code does not read); approvals of sign-in networks made by the new code
  are in `authorized_networks_v1`, which the old code does not read (with email off, irrelevant).
- Restore the step 2 dump only if the old code misbehaves on rows the new code wrote.

## Checks run on the branch (by the agent)

- `fluxer_api`: `tsc --noEmit` clean; production build (`pnpm --filter fluxer_api run build`,
  ASCII check included) passes; full vitest suite with `TZ=UTC`: 726 of 729 files pass; the 3 failing
  files are environmental: `HarvestUserData.test.ts` and `ThreadMaintenanceSweeps.test.ts` need
  Node 24+ (`fs.promises.mkdtempDisposable`; they pass under `node:26-trixie-slim`, the image's
  runtime, together with `StripeUtils.test.ts`, which only fails outside UTC), and
  `FontValidator.test.ts` failed once on a 50 ms timing bound under load (passed in the first run).
- `packages/constants` (1039), `schema` (582), `errors` (14), `limits` (25) tests and `tsc` pass.
- `fluxer_desktop`: `tsc` and its 25 tests pass. `fluxer_app`: all codegen steps, `lingui compile
  --strict` and `tsc` pass except the two wasm-generated modules (no `wasm32` target for the pinned
  Rust 1.100.1 here).
- Rust: `fluxer_admin` (38) and `fluxer_app_proxy` tests pass; `fluxer-media-proxy` tests pass in its
  Dockerfile's builder stage (125 + 7); `tools/ci/check-cargo-lockfiles.sh`: advisories ok for all
  four lockfiles.
- rexctl (`golang:1.27`, go1.27.4): `scripts/gen-adminapi.sh`, `go generate ./internal/settings` and
  `go build ./...`: no drift.
- `biome ci`: clean (one existing warning). `.forgejo/tests/build_images_workflow.test.sh`:
  `patch_applies_to_a_copy` fails because the member-cosmetics patch is already applied to
  `~/projects/fluxer` (not caused by this branch); the other cases pass.
- Gateway: not built or tested (upstream's code, unchanged by the fork; see the top of this note).
