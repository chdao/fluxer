# Upstream sync 2026-12-08 (branch `sync-upstream-2026-12-08`)

Fork-only notes, newest sync first. Nothing here has been deployed. Deploy steps:
`.forgejo/DEPLOY-upstream-2026-12-08.md`, with `.forgejo/DEPLOY-gateway-gleam.md` for the gateway.

| | Upstream commit | Date | Upstream API calver |
| --- | --- | --- | --- |
| Old base | `ee34297dc` fix(cassandra): read connection bootstrap at local quorum | 2026-11-20 | `fluxer-api@2026.1120.185209` |
| New base | `05172ea74` fix(gateway): build forum thread syncs once per channel update | 2026-12-08 | `fluxer-api@2026.1208.185402` |

- 495 upstream commits. Method as before: `git merge` of upstream `main` into a branch cut from
  `origin/main` (`f8cc1930e`); `.forgejo/upstream-version` is `2026.1208.185402`.
- Last full upstream release: `fluxer-release@2026.1208.185246` at `b28fa1fec`. After it upstream
  changed only the API (`370f5d849`, built by the fork), the web app (built by the fork) and the
  gateway (`05172ea74`), so upstream images of `b28fa1fec` are code-identical for every service the
  fork does not build.

## The gateway: ported to Gleam

Upstream rewrote `fluxer_gateway` from Erlang to Gleam (`41d2d0afb`, #4254, 2026-11-23) and deleted
every Erlang module the fork had changed. The merge took upstream's Gleam gateway unchanged; the
fork's gateway features were then ported onto it on `feat-gateway-gleam` (spec
`.forgejo/specs/2026-12-08-gateway-gleam-port-design.md`, plan
`.forgejo/plans/2026-12-08-gateway-gleam-port.md`; deploy `.forgejo/DEPLOY-gateway-gleam.md`). The
gateway image of this tree has every fork gateway feature again: the soundboard, member cosmetics
and guild tag events (with the passive bypass), `VOICE_CHANNEL_EFFECT_SEND`, READY
`gateway_features` (no API feature keys in READY), the unread counts identify bit, `tag` on users
and presences, presence activities with game icons (validated by the API, never a `steam_app_id`
on a presence), crash report redaction, and `nameplate_flags`, guild `tag` and member `cosmetics`
in the guild copy. The per-feature sections below name the Gleam hooks.

How the port is laid out, and the rules for the next upstream sync (spec §7):

- **One directory.** Fork code lives in `fluxer_gateway/src/fluxer_gateway/fork/` (`events`,
  `gateway_features`, `user_tag`, `activities`, `activities_store`, `activities_identify`,
  `activities_out`, `guild_activities`, `redact`) plus one Erlang module,
  `fluxer_gateway/src/fluxer_gateway_fork_redact.erl` (a logger filter must be an Erlang fun).
  Tests in `fluxer_gateway/test/fluxer_gateway/fork/`, client fixture copies in
  `fluxer_gateway/test/fixtures/fork/` (`SOURCE` names the client commit). Upstream never touches
  these; they merge clean.
- **Hooks.** Each upstream file has the smallest call into `fork/` that works, nothing reformatted
  or moved: `guild/sessions/passive.gleam` (`gate/1`, `bypasses/3`), `session/seed.gleam`
  (`from_api`), `gateway/identify.gleam`, `core/session.gleam` (`IdentifyFlags.unread_counts`),
  `session/manager/shard.gleam` (`unread_counts_capable`, activities at Identify, a session's
  activity row ended with its session), `core/guild_create.gleam` (`partial_fields`: `tag`),
  `guild/user_data.gleam` (`tag` on member users), `presence/profile.gleam` (the `Tag` field),
  `gateway/codec.gleam` (op 3 `activities`), `session/server.gleam` (`apply_presence`),
  `session/guilds.gleam` (`session_presence`), `presence/state.gleam`, `presence/manager.gleam`,
  `presence/payload.gleam`, `presence/event.gleam` (activities out), `guild/presence/row.gleam`
  (activities on guild presences and member lists), `app/application.gleam` (the activity table and
  the log filter).
- **Hook inventory test.** `fork/hooks_test.gleam` lists each hook as a file and the text of its
  call. A merge that takes upstream's side of a conflict in one of those files fails it by name
  instead of silently switching a feature off. On a conflict, keep upstream's change and put the
  hook back; when upstream moved the code, move the hook and update its line in `hooks_test`.
- **Wire epoch.** No type in `test/fluxer_gateway/docs/wire_epoch_test.gleam`'s cross-node list
  was changed, so `test/fixtures/wire_epoch*.txt` stay upstream's. If a later fork change must
  touch one of those types, stop and decide first: an appended fork epoch conflicts on every sync.
- **Registries to re-check each sync:** identify bit 30; the five guild event names and
  `VOICE_CHANNEL_EFFECT_SEND`; the `gateway_features` names; READY keys `gateway_features`,
  `enabled_gateway_features`, `disabled_gateway_features`; the presence key `activities`; the user
  key `tag`. If upstream adds its own `activities` to presences, the fork's side table goes and the
  fork keeps only its validation and icon rules.
- **Single node.** Activities live in a node-local table (`fork/activities_store.gleam`, ETS) and
  do not cross gateway nodes; the fork runs one gateway replica with clustering off.
- **Tests per sync.** The whole gateway suite (`scripts/gleam.sh test`, no filter) and the bouncer
  packages' tests, in the toolchain image built from the gateway Dockerfile's build stage (about 26
  minutes, 2 GB). The fork's CI runs only `fork/` and `wire_epoch` before each gateway image build.

The fork's old Erlang diff (`.forgejo/gateway-fork-erlang.patch`) is no longer a reference for any
checklist here. The Gleam gateway has run in production since 2026-12-09, so the patch was deleted
on 2026-12-10; it is still readable with `git show 83ebb4fd8:.forgejo/gateway-fork-erlang.patch`.

The API side of every feature is merged and tested; the API contract with the gateway is pinned on
both sides by `packages/constants/fixtures/gateway_port/` (`GatewayPortContract.test.ts` in the API,
`fork/scenario_end_to_end_test.gleam` in the gateway).

## Checked on this sync

- Registries: no upstream value collides with the fork's. Upstream took audit log actions 83-85
  (stage instances; the fork's are 130-135), permission bits 32 (`REQUEST_TO_SPEAK`) and 55
  (`MODERATE_STAGE`; the fork's are 42 and 45), identify flag bit 4 (`STAGE_CHANNELS`; the fork's is
  30), the gateway events `STAGE_*` and `VOICE_JOIN_QUEUED`, error codes `STAGE_*`; no duplicate value
  in `ApiErrorCodes.ts` or `ValidationErrorCodes.ts`; no new limit key, trait, ACL or preference field
  with a fork name (preferences field 26 is still the fork's).
- Member and guild row writers: typed full rows; `nick_and_role_changes_keep_cosmetics` and the
  cosmetics tests pass. The guild row insert names the tag columns.
- USER_UPDATE senders: upstream's age range and account claim paths go through
  `UserMappers.dispatchUserUpdate` (the scan test in `GuildTags.test.ts` passes). New partial-user
  paths (gift codes) go through `UserCacheService`, which decorates tags.
- Unread counts: upstream #4530 changed the message-read age gate (an age-restricted community
  restricts every channel; stage channels gated); `UnreadCountService` follows it. The Postgres KV
  executor changed only for counter increments and logging; the select SQL fixture still matches.
- Explicit imagery: upstream #4284 stopped classifying profile and guild assets; name banners
  follow it (Charles, 2026-12-08): `NameplateImageService` no longer refuses a banner the media
  proxy flags, on both the community and the personal surface. Size, format, animation, the banned
  hash list and the moderation file scan still apply.
- CDC (upstream's Cassandra to ClickHouse capture): the fork's tables are listed in `CDC_SKIPPED`.
- app-proxy CSP: upstream dropped its built-in connect sources; the natural TTS hosts are the fork's
  only built-in connect sources now.
- Regenerated: both OpenAPI documents, the preferences protobuf TS, `pnpm-lock.yaml`; rexctl's admin
  client and settings catalog show no drift. `internal/instance/shipped.json` and its generator are gone
  upstream (rexctl was rebuilt around the single image).

# Upstream sync 2026-11-21 (branch `sync/upstream-2026-11-21`)

Fork-only notes. Nothing here has been deployed; every step below is for the owner.

## Bases

| | Upstream commit | Date | Upstream API calver |
| --- | --- | --- | --- |
| Old base | `b80ae44b7` feat(roles): add image and emoji role icons | 2026-10-29 | `fluxer-api@2026.1029.220801` |
| New base | `ee34297dc` fix(cassandra): read connection bootstrap at local quorum | 2026-11-20 | `fluxer-api@2026.1120.185209` |

- 543 upstream commits (all linear, no merges), 2026-10-30 to 2026-11-20.
- The last full upstream release is `fluxer-release@2026.1120.164141` at `5663cb58d`
  (every image tagged there). `ee34297dc` is two commits later: `125b54ca5` (desktop only)
  and `ee34297dc` (API only, which the fork builds itself). So the upstream images
  built from `5663cb58d` are code-identical to `ee34297dc` for every service the fork
  does not build.
- `.forgejo/upstream-version` is now `2026.1120.185209`, so the CI image tag becomes
  `2026.1120.185209-sb.<sha9>`.
- Method: `git merge upstream/main` into a branch cut from `origin/main` (`ba98441b4`).
  Merge, not rebase: the fork's history is merge commits, its desktop and CI tags point
  at existing shas, and a rebase of 33 commits (8 of them merges) over 543 upstream
  commits would rewrite every one of them for no gain.

## Database

Production runs `FLUXER_DATABASE_BACKEND=postgres` (the Cassandra-shaped tables live as
rows of one key-value table, `table_name`/`row_key`/`row_data jsonb`). Upstream added
**no DDL migration** for that backend between the two bases:

- New logical tables (rows only, created on first write): `app_attest_*`,
  `billing_document*`, `custom_badges*`, `operator_pass_*` (certificates, labs, visionary),
  `voice_join_tokens`.
- New fields on existing rows (additive): `guilds.planned_join_waves_until`,
  `user_settings.regional_format / timestamp_format / allow_mature_content_on_ios`,
  `users.age_attested_at / attested_age_floor`, `voice_regions.hidden`,
  `voice_servers.draining / internal_endpoint / pinned_* / public_ipv4 / public_ipv6`,
  `favorite_memes.nsfw`, payments and Operator Pass billing fields.
- Opt-in, **manual** migrations only (not run at start): `rexctl migrate` /
  `fluxer_api/src/MigrateEntrypoint.ts` (S3 to filesystem storage, Valkey to Postgres
  key-value). Not needed here; do not run them.
- `ensurePostgresKvSchema` still runs at API start as before (unchanged).
- The new Postgres key-value store for Valkey (`FLUXER_KV_MODE=postgres`) is opt-in;
  production keeps Valkey.
- Cassandra target schema (`tools/dev/cassandra_target_schema.json`, dev/Cassandra only)
  gained the tables and columns above; the fork's `guild_soundboard_sounds` stays.
- Meilisearch: no index setting change; no reindex needed.

Reversibility: nothing is altered in place, so the schema is reversible by rolling the
images back. Rows written by the new code carry extra jsonb fields the old code ignores.

## Deployment stack: what to mirror into `~/projects/fluxer/k8s/`

Upstream `fluxer_rexctl/internal/stack/files/` was diffed from `4abd1a3ec` (the last
mirrored commit, README) to `ee34297dc`. A patch against a copy of the current manifests is
in **`.forgejo/k8s-changes.patch`** (apply from `~/projects/fluxer` with `patch -p1`; it
was dry-run checked, not applied):

1. Edge Caddyfile (`10-config.yaml`): route `/.well-known/webfinger` to `api:8080`
   (upstream added it at the old base already; it was never mirrored).
2. SeaweedFS (`20-infra.yaml`, `25-seaweedfs-init.yaml`): image `4.47` to `4.52`,
   `-s3.iam=false`, `-s3.concurrentFileUploadLimit=5`,
   `WEED_FILER_OPTIONS_MAX_FILE_NAME_LENGTH=1024`.
3. Snowflakes (`40-svc.yaml`): `FLUXER_SNOWFLAKES_WORKER_GUARD=true` (refuses to start while
   another snowflakes shard with the same worker id answers on NATS) **and**
   `strategy: Recreate`. Without Recreate the default rolling update starts the new pod
   while the old one runs: with the guard the rollout stalls, without it two id generators
   overlap (the current manifests already have that overlap on every restart).

Checked and needing **no** manifest change:

- New `x-fluxer-env` variables all default to empty or to the code default
  (`FLUXER_API_MAX_CONCURRENT_FORM_UPLOADS`, `FLUXER_AGE_POLICY_*`,
  `FLUXER_API_DISCOVERY_PUBLIC_ENDPOINT`, `FLUXER_KV_POSTGRES_*`,
  `FLUXER_LIVEKIT_BUNDLED` (code default `true`), `FLUXER_LIVEKIT_TURN_SERVERS`,
  `FLUXER_VOICE_*`, `FLUXER_ADMIN_SSO_*`, `FLUXER_APP_STATUS_PAGE_URL`).
- `FLUXER_MEDIA_PROXY_ATTACHMENT_URL_SECRETS_BASE64` moved from the common block to
  api / worker / media-proxy only; the ConfigMap's empty value still reaches them.
- app-proxy `FLUXER_S3_BUCKET_UPLOADS` now defaults to `fluxer-uploads` in compose; the
  binary already defaulted to it.
- Gateway health check moved from curl to bash `/dev/tcp`; the gateway image still ships
  curl, so the exec probe keeps working.
- Docker-only items: edge listen address, `:z` SELinux mount flags, `./ca` private-CA mount
  for api/worker (only for SMTP with a private CA; email is off), `import
  /etc/caddy/conf.d/sites/*.caddy`, `FLUXER_ADMIN_UPSTREAM`, profile memory knobs.
- New optional overlays not used here: filesystem object store, Postgres key-value,
  single-process Rust server (`fluxer-server` image), standalone voice servers.
- New optional secret `FLUXER_ACTIVITYPUB_SIGNING_KEY_BASE64` (RSA key the unfurl service
  signs fediverse fetches with). Empty is allowed; add it to `scripts/gen-secrets.sh` only
  if fediverse link previews matter.
- No new ports, volumes or required secrets; no service removed or renamed.

Upstream also maintains a Helm chart in `deploy/helm/fluxer` that tracks the same compose
file; it could replace the hand translation in future.

## Images

- Fork-built (CI on push to `main`): api (+ worker), gateway, media-proxy,
  app-proxy-self-hosted, admin (from member cosmetics on), tagged
  `2026.1120.185209-sb.<sha9 of the main commit>`. The moving `soundboard` tag is pushed
  only from `refs/heads/main`; a `workflow_dispatch` on another branch gets the immutable
  tag only. Running the fork's admin needs `.forgejo/k8s-changes-member-cosmetics.patch`
  applied to the deployment (admin moves to `FORK_IMAGES` in `scripts/pin-images.sh`).
- Upstream-pinned: snowflakes, users, gifs, messages, unfurl, push, static (and admin until
  the member-cosmetics patch is applied). Their
  digests **must move** to builds of `5663cb58d` (release `2026.1120.164141`). Run
  `scripts/pin-images.sh 2026.1120.185209-sb.<sha9>` and check every upstream image reports
  revision `5663cb58d` (or a later commit that does not touch that service). If `v1` does
  not point there yet, wait or pin the `fluxer-<image>@2026.1120.*` builds of `5663cb58d`
  explicitly. The current manifests still run fork images `…-sb.3cd56d1a3` /
  `…-sb.0227990fa`, older than `main`'s `ba98441b4`, so this rollout also ships `main`'s
  natural TTS CSP change and the Markdown fix.
- README "Upgrading" step 1 is stale (branch `soundboard`, worktree
  `~/src/fluxer-soundboard`); it is now `main` in any clone.

## Clients

- Gateway protocol: still `v=1`, same `zstd-stream` compression, same event names. READY
  gains `profile_restricted` on the user (additive). New error code
  `VOICE_E2EE_REQUIRED` (constant only; the gateway already refused non-E2EE joins to an
  E2EE call).
- REST: the only routes upstream removed are Operator Pass waitlist and wall-review routes
  (official-instance features). Every route Flaxative calls is unchanged:
  `/auth/login`, `/auth/login/mfa/totp`, `/auth/logout`, `/users/@me`,
  `/users/@me/channels`, `/users/@me/entrance-sounds`, `/users/:id/profile`,
  `/channels/:id/messages[/:id[/ack]]`, `/channels/:id/typing`,
  `/channels/:id/rtc-regions`, `/channels/:id/call[/…]`,
  `/voice/channels/:id/entrance-sound`, `/.well-known/fluxer`, and the fork's
  `/guilds/:id/soundboard-sounds[/:id]`, `/soundboard-default-sounds`,
  `/channels/:id/send-soundboard-sound`.
- Fork protocol (soundboard): permission bits `USE_SOUNDBOARD` 1<<42 and
  `USE_EXTERNAL_SOUNDS` 1<<45 are still unassigned upstream (upstream added no permission
  bit in this range; `ChannelConstants.ts` is unchanged); event names
  `GUILD_SOUNDBOARD_SOUND_*` / `VOICE_CHANNEL_EFFECT_SEND`, the endpoints and the synced
  preference field `soundboard_picker = 26` do not collide with anything upstream added.
  Existing roles with bits 42/45 keep their meaning.
- Web app: served by the fork's app-proxy image, always matches the server.
- Desktop fork: old installs keep working against the new server (same API/gateway
  versions). The next fork desktop build picks up upstream's shell changes; its
  self-hosted feed now stages the update in the background with upstream's
  `stageShellUpdate` and applies it from the update button (AppImage also on quit,
  Velopack on quit by upstream's own hook).

## Fork protocol: member cosmetics (re-check on every upstream sync)

Member cosmetics (name banners and name fonts, charles/fluxer-native sub-project 15) took
values from registries upstream also appends to. On every upstream merge, check that
upstream has not taken any of them; if it has, move the fork's value (and tell the client,
which vendors the OpenAPI document) rather than upstream's:

- **Audit log actions** `NAMEPLATE_CREATE = 133`, `NAMEPLATE_UPDATE = 134`,
  `NAMEPLATE_DELETE = 135` in `packages/constants/src/AuditLogActionType.ts` (the next free
  numbers after the soundboard's 130-132 on `a654f1286`). Stored audit entries keep the number,
  so a clash would relabel old entries: renumbering needs a note in the deploy document.
- API error codes `UNKNOWN_NAMEPLATE`, `UNKNOWN_COSMETIC_FONT`, `MAX_GUILD_NAMEPLATES`,
  `NAMEPLATE_BLOCKED_IN_GUILD`, `MAX_INSTANCE_FONTS`, `MAX_PERSONAL_NAMEPLATES` (personal name
  banners); validation codes `FONT_*` and `NAMEPLATE_*`.
- Admin ACLs `cosmetics:list|create|update|delete`; limit keys `max_guild_nameplates`,
  `nameplate_upload_max_size`, `feature_member_cosmetics`, `member_cosmetics_saves_per_minute`,
  `member_cosmetics_everywhere_per_minute` (the last two checked in `CosmeticsService`, with the
  routes' own limits `MEMBER_COSMETICS_UPDATE` / `MEMBER_COSMETICS_EVERYWHERE` at 60 a minute as
  a backstop).
- Gateway event `GUILD_NAMEPLATES_UPDATE` (passes upstream's `guild/dispatch/event.gleam` as any
  well-formed name; passive sessions get it through `fork/events.gleam` `passes_passive`, hooked in
  `guild/sessions/passive.gleam`) and the READY `gateway_features` entry `member_cosmetics`
  (`fork/gateway_features.gleam` `always_on`); discovery `features.member_cosmetics`. Members'
  `cosmetics` pass through the Gleam guild copy as raw wire (no hook; pinned by
  `fork/guild_copy_test.gleam`).
- Logical tables `guild_nameplates`, `guild_nameplates_by_id`, `nameplate_wearers`,
  `font_wearers`, `cosmetic_fonts`; fields `guild_members.nameplate_id / nameplate_hash /
  nameplate_source_guild_id / name_font_id / name_font_hash` and `guilds.nameplate_blocklist`.
- Media paths `nameplates/…` (`AssetKind::Nameplate`) and `cosmetic-fonts/…` (raw asset
  allow-list) in the media proxy.
- No explicit-imagery check on name banner uploads, as upstream for avatars and guild images
  (#4284): `NameplateImageService` goes through `decodeValidatedImage`, which asks the media proxy
  with `nsfw: 'allow'`. If upstream brings the classifier back for profile assets, decide again
  whether name banners follow.
- Merge `mapMemberFields` and the guild member row writers by hand: an upstream member write
  that rebuilds the row without the cosmetics fields would wipe them (pinned by
  `nick_and_role_changes_keep_cosmetics`).
- Regenerate `fluxer_api/src/api/openapi/openapi.json` and `fluxer_admin/openapi-admin.json`
  after the merge (never hand-merge them); `CosmeticsOpenApi.test.ts` checks every route is
  still there.
- `fluxer_api/Dockerfile` installs `opentype-sanitizer` (pinned to the trixie version) in the
  final stage for the font upload's `ots-sanitize` step (`FontSanitizer.ts`,
  charles/fluxer-native#1495). Keep it when merging upstream's Dockerfile, and update the pin
  when the base image moves to another Debian release (the build fails on a missing version).

Deploying it: `.forgejo/DEPLOY-member-cosmetics.md`.

## Fork protocol: game icons (re-check on every upstream sync)

Game icons (charles/fluxer-native#1502, spec `2026-11-28-fluxer-native-game-icons-design.md` in
charles/fluxer-native): a "Playing" activity carries the Steam game's icon, looked up once per
game and served from the instance's media host. On every upstream merge, check that upstream has
not taken any of these values, and that the upstream files below still have the fork's hunks:

- **Limit key** `feature_game_icons` (scope `user`, category `features`, toggle; default 1 in
  both `DEFAULT_STOCK_LIMITS` and `DEFAULT_RESTRICTED_LIMITS`) in `LIMIT_KEYS`,
  `LimitConfigMetadata.ts` and `LimitDefaults.ts`. Off for everyone (0 in every rule naming
  it) means no Steam request, `features.game_icons: false` and `game_icons` dropped from READY.
- **Rate-limit bucket** `user:game_icon_lookup` (`UserRateLimitConfigs.GAME_ICON_LOOKUP`, 30 a
  minute) for `POST /game-icons/steam/lookup`.
- **Routes** `POST /game-icons/steam/lookup` (body `{"app_id": <integer>}`; the id is kept out of
  the URL so edge access logs never pair a user with a game), `GET /admin/game-icons`,
  `DELETE /admin/game-icons/steam/{app_id}` (block), `POST /admin/game-icons/steam/{app_id}/unblock`,
  all admin ones behind `asset:purge`. Admin audit actions `list_game_icons` (read,
  `AdminAuditReadActions.LIST_GAME_ICONS`), `block_game_icon` and `unblock_game_icon` (writes),
  target type `game_icon`.
- **Schemas** (`@fluxer/schema`): `GameIconSchemas.ts` (`GameIconRef`, `OwnGameIconLookupRequest`,
  `OwnGameIconResponse`, `SteamAppIdType`/`SteamAppIdParam` (admin paths), `AdminGameIconQuery`, `AdminGameIconRow`,
  `AdminGameIconListResponse`, `AdminGameIconUnblockResponse`); `steam_app_id` on
  `PresenceActivityPayload` and `icon` on `PresenceActivityResponse`; `game_icons` in the
  instance features of `InstanceSchemas.ts`.
- **Logical table** `game_icons`, key `((source), app_id)` (`Tables.ts`,
  `tools/dev/cassandra_target_schema.json`; rows only on the Postgres KV backend). KV keys
  `game_icon:steam:<id>` (30 s lock), `game_icon_budget:*`, `game_icon:blob_candidates:steam`.
- **Worker** tasks `refreshGameIcon`, `refreshDueGameIcons` and `sweepGameIcons`
  (`WorkerTaskRegistry.ts`, `WorkerLaneConfig.ts`, all on `batch`), the cron `sweepGameIcons` at
  `0 30 4 * * *` (cleanup only) and the hourly cron `refreshDueGameIcons` at `0 40 * * * *`
  (`WorkerMain.ts`), which queues at most `REFRESH_PASS_CAP` (10) refreshes to run at once. Never
  queue game icon jobs with `runAt`: the fork's worker delays by NAK, and a delayed message counts
  against the lane's `maxAckPending`.
  `ProcessAssetDeletionQueue.ts` has a `game-icons/` branch: a queued `game-icons/…` key is
  deleted only if `isGameIconStorageKeyReferenced` says no row uses it when the queue runs.
- **Gateway** (Gleam, `fluxer_gateway/src/fluxer_gateway/fork/`): `activities.gleam`
  `parse_input` keeps a valid `steam_app_id` and drops any client `icon`; `parse_validated` (on
  the API's `validate_activities` answer) keeps a well-formed `icon` and drops `steam_app_id`.
  Validation runs in the session process (`activities_store.op3`, hooked in
  `session/server.gleam` `apply_presence`; at Identify `activities_identify.at_identify`, hooked in
  `session/manager/shard.gleam`), 2 s deadline, no retry; rows live in a node-local ETS table
  (`activities_store.gleam`). The presence side publishes them (`activities_out.gleam`, hooked in
  `presence/state.gleam`, `presence/manager.gleam`, `presence/event.gleam`, `presence/payload.gleam`,
  `session/guilds.gleam`); the guild side carries them on presences and member lists
  (`guild_activities.gleam`, hooked in `guild/presence/row.gleam`). `redact.gleam` and
  `fluxer_gateway_fork_redact.erl` (a primary logger filter installed from `app/application.gleam`)
  take any `steam_app_id` out of crash reports. READY `gateway_features` has `game_icons`
  (`gateway_features.gleam`), removed through the session data's `disabled_gateway_features`
  (`game_icons` there when the feature is off for everyone or for the session's user); discovery
  `features.game_icons`.
- **Media proxy**: `game-icons/<source>/<16 hex>.webp` as `AssetKind::GameIcon`
  (`asset_path.rs`, `constants.rs` 16..64 px, never enlarged; `stored/mod.rs` no `size` serves
  the stored file; `cache_key.rs` `game_icon`). `/_metadata` takes a new external option
  `follow_redirects` (absent means follow; `false` fails on the first 3xx with
  `metadata_external_redirect_refused`): `internal.rs`, `media_operations/{input,mod,failure}.rs`,
  `external/{fetch,mod}.rs`, `self_origin.rs`, `state.rs` (a test constructor). The API's
  `IMediaService` / `MediaService` gained `follow_redirects` and a per-call `timeoutMs`.
- **Shared feature checks**: `fluxer_api/src/api/limits/FeatureAvailability.ts`
  (`featureAvailableToSomeone`, `userHasFeature`, `featureMayBeOff`, `currentLimitSnapshot`) now
  holds the logic `MemberCosmeticsView.ts` had; the cosmetics functions call it.

Every upstream file the branch changes (new files are fork-only and not listed):

- API: `Tables.ts`, `admin/AdminAuditActions.ts`, `admin/controllers/index.ts`,
  `admin/tests/audit_coverage/AdminAuditRouteCoverage.test.ts`, `app/ControllerRegistry.ts`,
  `cosmetics/MemberCosmeticsView.ts`, `infrastructure/IMediaService.ts`,
  `infrastructure/MediaService.ts`, `instance/InstanceController.ts`,
  `middleware/ServiceSingletons.ts`, `rate_limit_configs/UserRateLimitConfig.ts`,
  `rpc/RpcService.ts` (`disabled_gateway_features`, the validator's icon service),
  `user/services/PresenceActivitiesValidator.ts`, `worker/WorkerLaneConfig.ts`,
  `worker/WorkerMain.ts`, `worker/WorkerTaskRegistry.ts`,
  `worker/tasks/ProcessAssetDeletionQueue.ts`, `worker/tests/ProcessAssetDeletionQueue.test.ts`
  (all under `fluxer_api/src/api/`), and the generated `openapi/openapi.json`.
- Packages: `constants/src/LimitConfigMetadata.ts`, `limits/src/LimitDefaults.ts`,
  `schema/src/domains/instance/InstanceSchemas.ts`,
  `schema/src/domains/user/PresenceActivitySchemas.ts` and its `.test.ts`.
- Gateway: the hooks of the gateway port (top of this file, "The gateway: ported to Gleam"); the
  activity rules are fork-only files under `src/fluxer_gateway/fork/`.
- Media proxy: `src/constants.rs`, `src/server/asset_path.rs`, `src/server/external/fetch.rs`,
  `src/server/external/mod.rs`, `src/server/media_operations/{failure,input,mod}.rs`,
  `src/server/routes/{dispatch,internal}.rs`, `src/server/self_origin.rs`,
  `src/server/state.rs`, `src/server/stored/mod.rs`, `src/server/transform/cache_key.rs`.
- Admin: the generated `fluxer_admin/openapi-admin.json` (the admin panel's API client is
  generated from it at build time; no admin page uses the game icon routes yet).
- Docs: `fluxer_docs/astro.config.ts`, `gateway/commands.md`, `gateway/events.md`,
  `http-api/instance.mdx`, `media-proxy/routes.mdx`; `tools/dev/cassandra_target_schema.json`.

Regenerate both OpenAPI documents after the merge; `GameIconsOpenApi.test.ts` checks every game
icon route is still there.

Deploying it: `.forgejo/DEPLOY-game-icons.md`.

## Fork protocol: personal name banners (re-check on every upstream sync)

Personal name banners (charles/fluxer-native#1516, spec
`2026-11-28-fluxer-native-personal-name-banners-design.md` in charles/fluxer-native, server plan
`2026-11-28-personal-name-banners-server.md`): each user uploads up to `max_personal_nameplates`
member-list name banners of their own and wears one per community; each community decides with
`nameplate_flags` bit 0 whether its member list shows them. Built on member cosmetics (above). On
every upstream merge, check that upstream has not taken any of these values, and that the
upstream files below still have the fork's hunks:

- **API error code** `MAX_PERSONAL_NAMEPLATES` (400, `MaxPersonalNameplatesError`) in
  `ApiErrorCodes.ts`, `ErrorCodeMappings.ts`, `ErrorI18nMessages.ts` and the 43 `weblate` locale
  files plus `messages.json` of `packages/errors/src/i18n/`. Reused codes: `UNKNOWN_NAMEPLATE`,
  `NAMEPLATE_BLOCKED_IN_GUILD`, `MISSING_PERMISSIONS`, `SERVICE_UNAVAILABLE` (503, `Retry-After`).
- **Limit key** `max_personal_nameplates` (scope `user`, category `expressions`, count 0-10,
  default 1 in both `DEFAULT_STOCK_LIMITS` and `DEFAULT_RESTRICTED_LIMITS`) in `LIMIT_KEYS`,
  `LIMIT_KEY_SCOPES`, `LimitConfigMetadata.ts` and `LimitDefaults.ts`;
  `nameplate_upload_max_size` changed scope `guild` -> `both`. Off for everyone is 0 in every rule
  naming the key (filtered rules only raise a value).
- **User trait** `no_personal_nameplates` (`UserTraits.NO_PERSONAL_NAMEPLATES` in
  `UserTraitConstants.ts`, admin-assigned, checked in code at upload, replace and save).
- **Constants** in the fork-only `CosmeticsConstants.ts`: `PERSONAL_SCOPE = 1n` (a personal
  banner's `guild_nameplates_by_id.guild_id`; never 0, which old code treats as an instance
  banner), `NAMEPLATE_FLAGS`, `NAMEPLATE_FLAGS_SUPPORTED`, `NAMEPLATE_FLAG_FLIPS`, the cache, settle,
  grace, retry and batch constants.
- **Tables and columns** (`Tables.ts`, `CosmeticsTypes.ts`, `GuildTypes.ts`,
  `tools/dev/cassandra_target_schema.json`; rows only on the Postgres KV backend, no DDL):
  new `user_nameplates` `((user_id), nameplate_id)` and `guild_personal_nameplate_wearers`
  `((guild_id), user_id)`; new columns `guild_nameplates_by_id.owner_id / slot`,
  `guild_members.personal_nameplate_id` and `guilds.nameplate_flags`. **Merge the guild and
  member row writers by hand**: an upstream write that rebuilds a row without these fields would
  wipe them (`mapMemberFields`, `GuildRepository`, `GuildModel.ts`, `models/Guild.ts`,
  `models/GuildMember.ts`).
- **Routes**: new `GET`/`POST /users/@me/nameplates`, `PUT`/`DELETE /users/@me/nameplates/{slot}`
  (the path names a slot 0-9, never a banner id: access logs pair a path with the caller's
  address), `GET /guilds/{g}/members/@me/cosmetics`; changed `PUT /guilds/{g}/members/@me/cosmetics`
  and `PUT /users/@me/cosmetics/everywhere` (`personal_nameplate_id`, answer `hidden_count`),
  `DELETE /guilds/{g}/members/{u}/cosmetics` (`personal_nameplate`), `PATCH /guilds/{g}`
  (`nameplate_flags`, bit 0 only, 4 flips per 10 minutes per guild, identifier
  `nameplate_flags:{guildId}`), admin `DELETE /admin/users/{u}/profile-fields` (field
  `personal_nameplate`) and the admin user response's `personal_nameplates`.
- **Rate-limit buckets** in `GuildRateLimitConfig.ts`: `user:personal_nameplate:upload` (5 per
  10 min, POST and PUT), `user:personal_nameplate:delete` (10 per 10 min),
  `user:personal_nameplate:list` (30 per 10 s), `guild:member_cosmetics:get` (30 per 10 s).
- **Worker**: clearing-job kinds `personal_replaced {nameplateId}`, `personal_deleted
  {nameplateId}`, `personal_display_changed {guildId}` in the `ClearJobPayload` union
  (`CosmeticsCleanup.ts`), `personalSlot` on the everywhere job (a slot, never an id); task
  `settlePersonalNameplates` on the `batch` lane (`WorkerTaskRegistry.ts`, `WorkerLaneConfig.ts`)
  and its cron `'20 * * * * *'` with `{ledger: false}` (`WorkerMain.ts`). No personal job uses
  `runAt`. **Only `settlePersonalNameplates` deletes a personal picture**, after re-checking the
  rows; never route a `nameplates/` key through `IAssetDeletionQueue`, whose old code deletes
  unchecked.
- **KV keys** (no user id in any): sorted sets `personal_nameplate:settle` (banner ids),
  `personal_nameplate:retired` (storage keys `nameplates/{id}/{digest}`), `personal_nameplate:jobs`
  (the ledger: `replaced:{id}`, `deleted:{id}`, `display:{guildId}`); the lock
  `cosmetics:personal:{userId}` (10 s).
- **Gateway opt-in key**: the RPC session data carries `enabled_gateway_features:
  ["personal_nameplates"]` (`RpcService.ts`, `RpcSchemas.ts`), and `disabled_gateway_features`
  adds `personal_nameplates` when it is off for everyone. The gateway's
  `fork/gateway_features.gleam` (hooked in `session/seed.gleam` `from_api`) lists an opt-in
  feature in READY only when the API names it there, and drops both keys from READY; the Gleam
  guild copy keeps `nameplate_flags` as sent (raw guild properties, no hook; pinned by
  `fork/guild_copy_test.gleam`). Discovery
  `features.personal_nameplates` (`InstanceController.ts`, `InstanceSchemas.ts`).
- **Wire**: `cosmetics.nameplate.personal: true` (`GuildMemberSchemas.ts`); guild
  `nameplate_flags`, always sent, 0 included (`GuildModel.ts`, `GuildResponseSchemas.ts`,
  `GuildRequestSchemas.ts`: the gateway merges GUILD_UPDATE into its stored guild, so a key left
  out at 0 would keep a cleared flag set there); the
  moderation surface `personal_nameplate` (`ContentModerationService.ts`); the enforcement notice
  label `enforcement.profile_field.personal_nameplate` (`ContentI18nMessages.ts` and its 43
  `weblate` locale files plus `messages.json`); the audit key `nameplate_flags` in
  `GUILD_SETTINGS_AUDIT_KEYS` (`GuildOperationsService.ts`) and in the guild snapshot of
  `AuditSerializationUtils.ts`.
- **Shared fixtures** `packages/constants/fixtures/personal_nameplates/` are read by the API,
  gateway and media-proxy tests and vendored byte for byte by the client: change them only with
  the client.

Every upstream file the branch changes (fork-only files, new or from member cosmetics, are not
listed):

- API (under `fluxer_api/src/api/`): `Tables.ts`, `admin/controllers/UserAdminController.ts`,
  `admin/models/UserTypes.ts`, `admin/services/AdminUserProfileService.ts`,
  `app/ControllerRegistry.ts`, `content_i18n/ContentI18nMessages.ts` (and its `weblate/`),
  `database/types/GuildTypes.ts`, `guild/GuildModel.ts`, `guild/repositories/GuildRepository.ts`,
  `guild/services/data/GuildOperationsService.ts`,
  `guild/services/member/GuildMemberEventService.ts`,
  `guild/services/member/GuildMemberOperationsService.ts`,
  `infrastructure/ContentModerationService.ts`, `instance/InstanceController.ts`,
  `middleware/RequestCacheMiddleware.ts`, `middleware/ServiceSingletons.ts`, `models/Guild.ts`,
  `models/GuildMember.ts`, `rate_limit_configs/GuildRateLimitConfig.ts`, `rpc/RpcService.ts`,
  `user/UserTraits.test.ts`, `user/services/UserDeletionService.ts`,
  `utils/AuditSerializationUtils.ts`, `worker/WorkerLaneConfig.ts`, `worker/WorkerMain.ts`,
  `worker/WorkerTaskRegistry.ts`, and the generated `openapi/openapi.json`.
- Packages: `constants/src/ApiErrorCodes.ts`, `constants/src/LimitConfigMetadata.ts`,
  `constants/src/UserTraitConstants.ts`, `errors/src/i18n/ErrorCodeMappings.ts`,
  `errors/src/i18n/ErrorI18nMessages.ts` (and its `weblate/`), `limits/src/LimitDefaults.ts`,
  `schema/src/domains/admin/AdminUserSchemas.ts`, `schema/src/domains/guild/GuildMemberSchemas.ts`,
  `schema/src/domains/guild/GuildRequestSchemas.ts`,
  `schema/src/domains/guild/GuildResponseSchemas.ts`,
  `schema/src/domains/instance/InstanceSchemas.ts`, `schema/src/domains/rpc/RpcSchemas.ts`.
- Gateway: `src/fluxer_gateway/session/seed.gleam` (the `gateway_features` hook).
- Media proxy: `src/server/asset_path.rs` (a contract test only, no behaviour change).
- Admin: `src/api/types/common.rs`, `src/templates/pages/user_detail_tabs/account.rs`, and the
  generated `openapi-admin.json`.
- Docs: `admin-api/users.mdx`, `gateway/events.md`, `http-api/errors.md`,
  `http-api/guild-members.mdx`, `http-api/guilds.mdx`, `http-api/instance.mdx`;
  `tools/dev/cassandra_target_schema.json`.

Regenerate both OpenAPI documents after the merge; `PersonalNameplatesOpenApi.test.ts` checks every
personal banner route and field is still there and that no personal path holds a banner id.

Deploying it: `.forgejo/DEPLOY-personal-name-banners.md`.

## Fork protocol: flag banners (re-check on every upstream sync)

Flag banners (charles/fluxer-native#1528): a member wears a country or region code (no picture;
clients draw the flag) per community, beside the name banners above; each community decides with
`nameplate_flags` bit 2 whether its member list shows them. On every upstream merge, check that
upstream has not taken any of these values, and that the upstream files below keep the fork's hunks:

- **Limit key** `feature_flag_banners` (scope `user`, category `features`, toggle, default 1 stock
  and restricted) in `LIMIT_KEYS`, `LIMIT_KEY_SCOPES`, `LimitConfigMetadata.ts`, `LimitDefaults.ts`.
- **User trait** `no_flag_banners` (`UserTraits.NO_FLAG_BANNERS`).
- **Constants** in `CosmeticsConstants.ts`: `FLAG_BANNER_CODES` (249 ISO 3166-1 alpha-2 + EU, UN),
  `FLAG_BANNER_SUBDIVISION_CODES` (`CA-QC`, `US-MD`), `FLAG_BANNER_ALL_CODES`,
  `FLAG_BANNER_CODE_PATTERN`, `isFlagBannerCode`; `NAMEPLATE_FLAGS.HIDE_FLAGS = 4`,
  `NAMEPLATE_FLAGS_SUPPORTED = 5`.
- **Column** `guild_members.flag_banner` (text) in `GuildTypes.ts`, `models/GuildMember.ts`, the two
  new-member writers and `tools/dev/cassandra_target_schema.json`. **Merge member row writers by
  hand**, as for `personal_nameplate_id`.
- **Guild PATCH**: `nameplate_flags_mask` (1, 4 or 5; absent = 1) in `GuildUpdateRequest`, applied by
  `PersonalDisplaySwitch.prepare`.
- **Request and response fields**: `flag` on `MemberCosmeticsUpdateRequest` and
  `MemberCosmeticsResetRequest`, `flag`/`flag_displayed` on `MyGuildCosmeticsResponse`,
  `cosmetics.flag` on `MemberCosmeticsResponse`, `features.flag_banners`, the admin clear field
  `flag_banner` (and its `enforcement.profile_field.flag_banner` content message in the 43 locales).
- **Jobs**: clearing-job kind `flag_display_changed` and ledger entry `flag_display:<guild>` in
  `personal_nameplate:jobs`; the "use everywhere" payload key `flag: true` (the code is in the
  request's `cosmetics:everywhere:<user>` record as `flagValue`).
- **Gateway**: `flag_banners` in `fork/gateway_features.gleam` `opt_in/0`; the API adds it
  to `ENABLED_GATEWAY_FEATURES` in `RpcService.ts`.
- **Fixtures** `packages/constants/fixtures/flag_banners/` are vendored by the client: change them
  only together with the client.

## Fork protocol: community tags (re-check on every upstream sync)

Community tags (charles/fluxer-native#1530): a community sets a short tag (1-4 letters or digits) and
badge, and each user may wear one community's tag after their name everywhere. On every upstream
merge, check that upstream has not taken any of these values, and that the upstream files below
keep the fork's hunks:

- **Limit key** `feature_guild_tags` (scope `user`, category `features`, toggle, default 1 stock
  and restricted); **trait** `no_guild_tag` (`UserTraits.NO_GUILD_TAG`).
- **Constants** `packages/constants/src/GuildTagConstants.ts` (the text rule and its table
  `fixtures/guild_tags/text_validation.json`); `NAMEPLATE_FLAGS.HIDE_OTHER_TAGS = 8`,
  `NAMEPLATE_FLAGS_SUPPORTED = 13`, `NAMEPLATE_FLAGS_MASKS`.
- **Storage**: columns `guilds.tag_text`, `tag_badge_emoji_id`, `tag_badge_emoji_name`,
  `tag_badge_animated`, `tag_invite_code`, `tag_generation` (and `user_guild_tags.tag_generation`) (in `GuildTypes.ts`, `models/Guild.ts`, the full-row
  insert in `GuildOperationsService.createGuild` and `cassandra_target_schema.json`); tables
  `user_guild_tags ((user_id))` and `guild_tag_wearers ((guild_id), user_id)`. **Merge guild row
  writers by hand**: a full-row insert must name the tag columns.
- **User serialisation**: the worn tag is resolved by the API, never by the upstream users or
  messages services (`GuildTagResolver`): `UserCacheService.getUserPartialResponses`, the
  `createMessageResponseDataService` wrapper, reaction users, `withOwnGuildTag` on `GET /users/@me`,
  `dispatchUserUpdate` and the RPC session data. **If upstream adds a path that builds partial
  users, decorate it.** `tag` on `UserPartialResponse`, `tag` on `GuildResponse`
  (`mapGuildToGuildResponse`, always sent).
- **Visibility**: `GuildTagEligibility.tagVisibleToOthers` mirrors who `mapUserToPartialResponse`
  hides or restricts. **If upstream changes those rules, change it too.**
- **Admin route** `POST /admin/guild-tags/reconciles` (`GuildAdminController`).
- **Events**: `GUILD_TAG_UPDATE` (API `GatewayDispatchEvent`; gateway passive bypass in
  `fork/events.gleam`, hooked in `guild/sessions/passive.gleam`); worker task
  `clearGuildTagWearers` (lane config and registry); the
  ledger `guild_tag:jobs` drained by a pass in `settlePersonalNameplates`.
- **Hooks**: `GuildRepository.deleteMember` and `.delete`, `InviteRepository.delete`,
  `EmojiService.deleteEmoji`, `AdminAssetPurgeService` (`GuildTagHooks.ts`).
- **Gateway**: `fork/user_tag.gleam` (`normalize`: known keys only, `null` means off, anything
  else absent; none for a restricted profile), hooked in `core/guild_create.gleam`
  `partial_fields` (READY `users`), `presence/profile.gleam` (the `Tag` field of presence users,
  never `tag: null`, an update without the key keeps the held tag) and `guild/user_data.gleam`
  (member users: an author's absent `tag` keeps it, a presence user's absent `tag` takes it off);
  the guild's own `tag` passes through the guild copy; `guild_tags` in
  `fork/gateway_features.gleam` `opt_in/0`; the API's `ENABLED_GATEWAY_FEATURES`.
- **Admin**: clear field `guild_tag` (users, with `enforcement.profile_field.guild_tag` in the 43
  locales) and `tag` (guilds, `ClearGuildFieldsRequest`).
- **Fixtures** `packages/constants/fixtures/guild_tags/` are vendored by the client: change them
  only together with the client.

Deploying it: `.forgejo/DEPLOY-guild-tags.md`.

## Fork protocol: unread counts (re-check on every upstream sync)

Unread counts (charles/fluxer-native, "Unread counts in the community rail"): the server counts, on
demand, how many messages of a community channel are newer than the user's read marker (capped at
100), on READY's read states for sessions that ask and through one route. No table, column, event or
write on the message path. On every upstream merge, check that upstream has not taken any of these
values, and that the upstream files below keep the fork's hunks:

- **Identify flag bit 30**: `GatewayIdentifyFlags.UNREAD_COUNTS = 1 << 30`
  (`packages/constants/src/GatewayConstants.ts`) and `flag_unread_counts` (`0x4000_0000`) in the
  gateway's `gateway/identify.gleam`, read into `IdentifyFlags.unread_counts`
  (`core/session.gleam`). Upstream uses bits 1 to 4 (bit 4, `STAGE_CHANNELS`, since the 2026-12-08
  sync); bit 30 was picked far from them.
  **If upstream ever assigns bit 30, move the fork's bit and the client's `IDENTIFY_FLAGS` together**:
  Flaxative sets it on every server, so an upstream meaning for bit 30 would be switched on by it.
- **Session RPC**: `unread_counts_capable` on the session request (`RpcSchemas.ts`), added by
  `add_flag("unread_counts_capable", identify.flags.unread_counts)` in the gateway's
  `session/manager/shard.gleam` `fetch_seed`, next to `guild_visits_capable`. Read in
  `RpcService.handleRpcRequest` as `unreadCountsCapable`.
- **Read state keys** `unread_count` (0..=100) and `unread_through` (snowflake string), optional, on
  `ReadStateResponse` in `packages/schema/src/domains/gateway/GatewaySchemas.ts` and on the RPC copy
  in `RpcSchemas.ts`; written by `mapReadStateResponse`'s optional second argument
  (`ReadStateResponseMapper.ts`). **If upstream adds a key with either name, rename the fork's.**
- **Route** `POST /read-states/unread-counts` (operation id `get_unread_counts`, tag `Read States`),
  schemas `UnreadCountsRequest` / `UnreadCountsResponse` in `ChannelRequestSchemas.ts`, rate limit
  `READ_STATE_UNREAD_COUNTS` (bucket `read_state:unread_counts`, 10 per 10 s) in
  `MiscRateLimitConfig.ts`.
- **Capability**: discovery `features.unread_counts` (`InstanceController.ts`, `InstanceSchemas.ts`);
  `unread_counts` in the gateway's `fork/gateway_features.gleam` `opt_in/0` and in the API's
  `ENABLED_GATEWAY_FEATURES` (`RpcService.ts`). It is an opt-in feature: a gateway lists it only when
  the API behind it does.
- **Off switch**: the limit key `feature_unread_counts` (default 1; `LimitConfigMetadata.ts`,
  `LimitDefaults.ts`, `read_state/UnreadCountAvailability.ts`). At 0 for everyone discovery says
  `false`; at 0 for a user, `disabledGatewayFeatures` (`RpcService.ts`) lists `unread_counts`, READY
  runs no count, and the route answers as an unknown route (`UnreadCountsForCaller` in
  `ReadStateController.ts`). **If upstream adds a limit key with that name, rename the fork's.**
- **READY step** `count_unread` in `RpcService.handleSessionRequest` (started beside the rest of READY,
  awaited before `map_read_states`, recorded with `timings.record`); `countUnreadForSession` never
  rejects. **If upstream reshapes `handleSessionRequest` or the read state mapping, keep the step and the
  mapping's second argument.**
- **Repository methods** `MessageDataRepository.countMessagesAfter` and `getChannelStates`;
  `ReadStateRepository.listReadStatesForChannels` / `ReadStateService.getReadStatesForChannels`. They
  reuse the existing bucket and message statements with `columns: ['message_id']`. If upstream changes
  the message bucket layout (`channel_message_buckets`, `makeBucket`) or `channel_state`, re-run
  `UnreadCountQuery.test.ts` and `UnreadCountPostgresKvPlan.test.ts` (every statement must still be
  planned without a scan by the Postgres KV planner, and its `messages` reads must select no
  `row_data`).
- **Key-only reads in `PostgresKvQueryExecutor`** (an upstream file), **opt-in**: `KvQueryMeta.keyOnly`
  (`CassandraTypes.ts`), set only by `Table.select({keyOnly: true})` (`CassandraTableDsl.ts`, which
  refuses it for a select that names a non-key column or no columns, and keeps the whole-row meta in
  the CQL registry); `keyOnlyRead`/`rowFromRowKey`, and `orderedWalk`/`orderedBatch` selecting
  `kv.row_key` alone (statement name suffix `_keys`) only for a select with `keyOnly` whose columns,
  WHERE columns and ORDER BY column are all primary-key columns; a key that does not decode leaves the
  walk, and the select reads whole rows instead. Only the unread count's two message-id reads
  (`fetchMessageIdsLatestDescQuery`, `fetchMessageIdsAfterDescQuery` in `MessageDataRepository.ts`) opt
  in; every other select, key-column-only or not, takes the full-row path and sends the SQL and
  statement name of `origin/main` (`PostgresKvKeyOnlyOptIn.test.ts`, against
  `database/tests/fixtures/PostgresKvSelectSqlOriginMain.json`; if upstream changes the executor's
  SQL on purpose, regenerate that fixture from upstream's code, not from the fork's).
  **If upstream reshapes the ordered walk, keep the key-only path** (or the counts read every counted
  message's full row again) and re-run `UnreadCountPostgresKvPlan.test.ts` and the executor's own
  tests (`PostgresKvQueryPlan.test.ts`, `PostgresKvExactnessFuzz.test.ts`, `PostgresKvRustParity.test.ts`)
  and `PostgresKvKeyOnlyOptIn.test.ts`.
- **Authorisation** reuses `loadChannelMeta`, `THREAD_CHANNEL_TYPES` (`experiment/ChannelThreadsGate.ts`),
  the gateway's `getViewableChannels`, `getUserPermissions` (per viewable channel) and `getGuildData`,
  and `computeEffectiveChannelNsfw`. It copies what reading messages requires: Read Message History
  or the guild's `message_history_cutoff` (`MessageRetrievalService.canAccessMessage`), and the age
  gate of `BaseChannelAuthService.getGuildChannelAuth` (`AGE_GATED_CHANNEL_TYPES` in
  `UnreadCountService.ts` mirrors its channel types). **If upstream changes either rule (a new
  permission for reading history, other age-gated types, a different cutoff comparison), change
  `UnreadCountService.authorise` to match**, and re-run `UnreadCountService.test.ts`,
  `UnreadCountRoute.test.ts` and `UnreadCountReady.test.ts`.
- Regenerate `fluxer_api/src/api/openapi/openapi.json` after the merge (never hand-merge it); the
  client vendors the route's types.

Upstream files the branch changes: `packages/constants/src/GatewayConstants.ts`,
`packages/constants/src/LimitConfigMetadata.ts`, `packages/limits/src/LimitDefaults.ts`,
`fluxer_api/src/api/database/{PostgresKvQueryExecutor.ts,CassandraTableDsl.ts,CassandraTypes.ts}`, `fluxer_admin/openapi-admin.json` (generated),
`packages/schema/src/domains/{gateway/GatewaySchemas.ts,channel/ChannelRequestSchemas.ts,instance/InstanceSchemas.ts,rpc/RpcSchemas.ts}`,
`fluxer_api/src/api/{instance/InstanceController.ts,middleware/ServiceSingletons.ts,rate_limit_configs/MiscRateLimitConfig.ts,rpc/RpcService.ts}`,
`fluxer_api/src/api/read_state/{ReadStateController.ts,ReadStateRepository.ts,ReadStateRequestService.ts,ReadStateResponseMapper.ts,ReadStateService.ts}`,
`fluxer_api/src/api/channel/repositories/message/MessageDataRepository.ts`,
`fluxer_gateway/src/fluxer_gateway/{gateway/identify.gleam,core/session.gleam,session/manager/shard.gleam,session/seed.gleam}`, the
`fluxer_docs` pages `http-api/read-states.mdx`, `http-api/instance.mdx`, `gateway/commands.md`,
`gateway/events.md`. Fork-only files: `packages/constants/src/UnreadCountConstants.ts`,
`fluxer_api/src/api/read_state/UnreadCountService.ts`, `fluxer_api/src/api/read_state/UnreadCountAvailability.ts`,
the `UnreadCount*` tests,
`fluxer_gateway/test/fluxer_gateway/fork/unread_counts_test.gleam`.

Deploying it: `.forgejo/DEPLOY-unread-counts.md`.

## Fork protocol: preset banners (re-check on every upstream sync)

Preset banners (charles/fluxer-native, "Preset name banners"): a member wears one of twenty built-in
name banners per community. It is not a picture: the server stores and sends only a short lower-case
code, and clients draw it from a recipe they ship. No table, no job kind, no route, no event, no DDL.
On every upstream merge, check that upstream has not taken any of these values, and that the
upstream files below keep the fork's hunks:

- **Limit key** `feature_preset_banners` (scope `user`, category `features`, toggle, default 1 stock
  and restricted) in `LIMIT_KEYS`, `LIMIT_KEY_SCOPES`, `LimitConfigMetadata.ts`, `LimitDefaults.ts`;
  read through `fluxer_api/src/api/cosmetics/PresetBannerAvailability.ts`
  (`PRESET_BANNERS_FEATURE_KEY`, `presetBannersAvailable`, `userMayWearPresetBanner`). No trait, no
  admin clear field, no community switch. **If upstream adds a limit key with that name, rename the
  fork's.**
- **Constants** in `CosmeticsConstants.ts`: `PRESET_BANNER_CODES` (the twenty codes, in order; frozen:
  the client checks its recipes against them), `PRESET_BANNER_CODE_PATTERN` (`^[a-z][a-z0-9_]{1,15}$`),
  `isPresetBannerCode`.
- **Personal presets**: `PERSONAL_PRESET_BANNER_CODES` (`spacecity`; `isPresetBannerCode` accepts them
  too, `ALL_PRESET_BANNER_CODES` is both lists, the schema's `PresetBannerCodeType` enum is both), owned
  per instance through `FLUXER_PERSONAL_PRESETS` (`code:userId[,userId...][;...]`, read once by
  `fluxer_api/src/api/cosmetics/PersonalPresets.ts`, api and worker). A non-owner's code is refused as a
  non-code: per requester by the request schema (`memberCosmeticsUpdateRequestFor`, the controller's
  `schemaFor`), and `INVALID_PRESET` in `WearCheck` and `wornChoice` for jobs and the standing choice.
  `personal_presets` (the requester's own codes) on `MyGuildCosmeticsResponse` and
  `CosmeticsCatalogueResponse`; `getCatalogue` takes the caller. No owner id in code, tests or docs.
- **Column** `guild_members.preset_banner` (text; model field `presetBanner`) in `GuildTypes.ts`,
  `models/GuildMember.ts`, the two new-member writers (`GuildMemberOperationsService.ts`,
  `GuildOperationsService.ts`, which write `preset_banner: null`) and
  `tools/dev/cassandra_target_schema.json`. **Merge member row writers by hand**, as for
  `flag_banner`.
- **Standing choice**: the column `user_cosmetics_defaults.preset` (`CosmeticsTypes.ts`,
  `CosmeticsDefaultRepository.ts`, `CosmeticsDefaults.ts`), applied on a join only where the member
  wears neither a flag nor a preset there.
- **Request and response fields**: `preset` on `MemberCosmeticsUpdateRequest` (the schema
  `PresetBannerCodeType`), `cosmetics.preset` on `MemberCosmeticsResponse` (`GuildMemberSchemas.ts`),
  `preset`/`preset_displayed` on `MyGuildCosmeticsResponse`, `features.preset_banners`
  (`InstanceSchemas.ts`, `InstanceController.ts`). `MemberCosmeticsResetRequest` has **no** preset
  field: `nameplate: true` and the empty body clear it (`CosmeticsService.resetCosmetics`), and
  the audit entry has a change on `preset`.
- **The one-of rule** in `chosenColumns` (`CosmeticsService.ts`), the one function that builds the
  member row: a preset code clears `flag_banner`, a flag code clears `preset_banner`, `null` clears
  only its own column; `refusesFlagAndPreset` (`WearCheck.ts`) refuses both codes in one request with
  `INVALID_FORM_BODY` on `preset` before anything is written. **If upstream ever reshapes the member
  row writers, keep every write going through `chosenColumns`.**
- **"Use everywhere" job**: the payload key `preset: true` (the code stays in the request's
  `cosmetics:everywhere:<user>` record as `presetValue`), and the cross-field supersede in
  `fieldsOfChoice` (a preset request supersedes an earlier flag request and the reverse).
- **Payloads**: `resolvePreset` in `MemberCosmeticsView.ts` (listed code, `feature_preset_banners` on
  for the member; reads no guild). `resolveMemberCosmetics` sends `preset` only when it sends no `flag`,
  so a row holding both (an old API pod's flag save during a mixed-version rollout) shows the flag
  only.
- **Capability**: `preset_banners` in the API's `ENABLED_GATEWAY_FEATURES` (last) and in
  `disabledGatewayFeatures` when `!presetBannersAvailable()` (`RpcService.ts`). On the gateway side it
  is the last entry of the opt-in list in
  `fluxer_gateway/src/fluxer_gateway/fork/gateway_features.gleam` (the Gleam gateway of the
  2026-12-08 upstream sync plus the fork's port, branch `sync-upstream-2026-12-08`; port spec
  sections 4.2 and 9). The gateway has no other preset code: `cosmetics.preset` passes through a
  member as raw wire. The branch was first cut from the pre-sync Erlang `main` (`f8cc1930e`) and is
  now rebased onto the synced branch as `presets-rebased`: its Erlang change
  (`session_ready_dispatch:opt_in_gateway_features/0`) and eunit
  (`preset_banners_features_tests.erl`) are gone with the Erlang gateway. In their place the Gleam
  test `fluxer_gateway/test/fluxer_gateway/fork/preset_banners_test.gleam` reads this branch's
  `packages/constants/fixtures/preset_banners/` files: READY's `gateway_features` with
  `preset_banners` last (`ready_gateway_features.json`, also turned off by
  `disabled_gateway_features`), and `cosmetics.preset` passing through a member unchanged
  (`member_with_preset.json`, `wear_response.json`: guild load, GUILD_CREATE, READY, and
  GUILD_MEMBER_UPDATE putting it on and taking it off). **If upstream reshapes the Gleam gateway's
  READY or member copy, keep that test passing.**
- **Fixtures** `packages/constants/fixtures/preset_banners/` are vendored by the client byte for
  byte: change them only together with the client (and its `SOURCE` hashes).
- Regenerate `fluxer_api/src/api/openapi/openapi.json` and `fluxer_admin/openapi-admin.json` after
  the merge (never hand-merge them).

Upstream files the branch changes: `packages/constants/src/{CosmeticsConstants.ts,LimitConfigMetadata.ts}`,
`packages/limits/src/LimitDefaults.ts`,
`packages/schema/src/domains/{cosmetics/CosmeticsSchemas.ts,guild/GuildMemberSchemas.ts,instance/InstanceSchemas.ts}`,
`fluxer_api/src/api/{database/types/GuildTypes.ts,database/types/CosmeticsTypes.ts,models/GuildMember.ts,instance/InstanceController.ts,rpc/RpcService.ts}`,
`fluxer_api/src/api/guild/services/{data/GuildOperationsService.ts,member/GuildMemberOperationsService.ts}`,
`tools/dev/cassandra_target_schema.json`, the generated `openapi.json` and `openapi-admin.json`, the
`fluxer_docs` pages `http-api/member-cosmetics.mdx`, `http-api/guild-members.mdx`,
`http-api/instance.mdx` and `gateway/events.md`. Fork-only files it changes:
`fluxer_api/src/api/cosmetics/{CosmeticsController.ts,CosmeticsService.ts,CosmeticsEverywhere.ts,CosmeticsDefaults.ts,CosmeticsDefaultRepository.ts,MemberCosmeticsView.ts,WearCheck.ts}`.
Fork-only files it adds: `fluxer_api/src/api/cosmetics/PresetBannerAvailability.ts`, the
`PresetBanner*` tests, `packages/constants/fixtures/preset_banners/`, and the gateway test
`fluxer_gateway/test/fluxer_gateway/fork/preset_banners_test.gleam`.

Deploying it: `.forgejo/DEPLOY-preset-banners.md`.

## Rollback

1. Before applying: dump Postgres (`backups/`, as in the README) — it holds every
   account, guild, message and soundboard row, including the key-value table. Snapshot or
   copy the SeaweedFS PVC too: 4.47 to 4.52 is a forward upgrade of its on-disk metadata
   and the old binary is not guaranteed to read what the new one writes.
2. Valkey, NATS JetStream and Meilisearch can be left as they are (cache, queues, index).
3. To roll back: re-apply the previous manifests (old image tags and digests, SeaweedFS
   4.47) and restore the Postgres dump only if the old code misbehaves on rows the new code
   wrote.
