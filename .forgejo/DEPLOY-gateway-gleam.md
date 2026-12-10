# Deploying the Gleam gateway (the fork's gateway port)

**Deployed.** Production has run the Gleam gateway since 2026-12-09 01:11 UTC, together with the
synced API (`DEPLOY-upstream-2026-12-08.md`): one gateway replica, `strategy: Recreate`, clustering
off, because the fork's presence activities live in a node-local table and do not cross gateway
nodes (section 2). Charles ran the rollout; the agents wrote the branch, this note and the manifest
patch, and later read the deployment back with `kubectl get` only. The images now in production
are in section 6. The old Erlang gateway's diff (`.forgejo/gateway-fork-erlang.patch`) was deleted
on 2026-12-10, once this deploy was confirmed.

The sections below are the runbook as it was written before the deploy, kept for the next gateway
change and for the rollback rules.

What ships: the fork's gateway features on upstream's Gleam gateway (spec
`.forgejo/specs/2026-12-08-gateway-gleam-port-design.md`, plan
`.forgejo/plans/2026-12-08-gateway-gleam-port.md`), branch `feat-gateway-gleam` of `charles/fluxer`,
cut from `sync-upstream-2026-12-08`. It goes into the sync branch, the sync branch into `main`, and
everything deploys together with `.forgejo/DEPLOY-upstream-2026-12-08.md`. This note adds only
what is specific to the gateway.

What the gateway does again, as the Erlang fork gateway (`fluxer-gateway:2026.1120.185209-sb.7ee00f0f0`)
did:

- **Guild events** `GUILD_SOUNDBOARD_SOUND_CREATE|UPDATE|DELETE`, `GUILD_NAMEPLATES_UPDATE`,
  `GUILD_TAG_UPDATE` reach every session, passive ones in large communities included;
  `VOICE_CHANNEL_EFFECT_SEND` reaches the user's sessions.
- **READY `gateway_features`**: `presence_activities`, `member_cosmetics`, `game_icons` always, then
  `personal_nameplates`, `flag_banners`, `guild_tags`, `nameplate_switches_external`, `unread_counts`
  (and `preset_banners`, once that branch merges) when the API names them; never the API's
  `enabled_gateway_features` / `disabled_gateway_features`.
- **Identify bit 30** reaches the session RPC as `unread_counts_capable: true`.
- **`tag`** on READY `users`, presence users, member users and DM recipients, never `"tag": null` on
  a user others receive.
- **Presence activities and game icons**: op 3 and Identify `activities` are validated by the API
  (`validate_activities`, 2 s deadline, no retry) and shown on every presence object
  (`"activities": []` when none), with the icon and cover, never `steam_app_id`.
- **No Steam app id in a crash report or log** (a primary logger filter, installed at start).
- **Guild copy**: `nameplate_flags`, the guild's `tag` and members' `cosmetics` pass through.

Differences a client or an operator can see (all deliberate, spec §4.6 and §2):

- JSON key order differs from the Erlang gateway (equal as JSON values).
- An Identify that carries activities waits for one validation RPC (at most 2 s) before READY.
- Activities do not cross gateway nodes: **one replica, cluster off** (section 2).

## Flaxative and the restart

The gateway restarts once: every websocket drops, Flaxative and the web app reconnect and
identify again (a resume cannot succeed across the restart: the sessions are gone).

Flaxative (`origin/settings` of charles/fluxer-native, read for Task 12): its Identify carries the
running game in `presence.activities` **without `steam_app_id`**, and the one op 3 it sends after
READY carries it again **with** the app id; a RESUMED sends that op 3 again. So, for a user who is
playing, a reconnect costs two `validate_activities` calls (the two inputs differ): READY's
presence shows the name, and the icon follows within a moment of the op 3. Unchanged input after
that costs no RPC.

## 0. Before: what must be merged

1. This branch into `sync-upstream-2026-12-08` (the fork PR; not merged by an agent).
2. The sync branch into `main`. The push to `main` builds all five fork images from one commit,
   the gateway included. The gateway build first runs the fork's gateway tests and upstream's
   wire-epoch guard in the Dockerfile's build stage (`.forgejo/workflows/build-images.yaml`, step
   "Test gateway"); a failure there stops the job before any image is pushed.
3. `TAG=2026.1208.185402-sb.<sha9 of that main commit>`.

## 1. Order

**One rollout** of api (and worker), gateway, media-proxy, app-proxy and admin, all from the same
`main` commit, with the upstream images of `DEPLOY-upstream-2026-12-08.md`. The API first or
together with the gateway, **never the Gleam gateway against the pre-sync API** (that pairing was
never examined; upstream wrote the Gleam gateway against its own newer API).

`scripts/pin-images.sh "$TAG"` is safe again: it moves the gateway to the Gleam image with the
other fork images, which is what this deploy wants. Use it in step 3 of
`DEPLOY-upstream-2026-12-08.md` instead of pinning by hand.

## 2. Manifest changes

`.forgejo/k8s-changes-gateway-gleam.patch`, derived from `fluxer_gateway/src/fluxer_gateway/config/settings.gleam`,
`fluxer_gateway/Dockerfile`, `fluxer_gateway/scripts/docker_entrypoint.sh`,
`fluxer_gateway/config/vm.args.src`, the gateway child of upstream's single-image launcher
(`fluxer_native/internal/children/catalog.go`) and the operator settings reference
(`fluxer_docs/src/content/docs/operator/settings.mdx`). Upstream's Helm chart
(`deploy/helm/fluxer`) runs every service in one pod from the single image and has no gateway
deployment to compare with. **The patch was not checked against the live manifests**: dry-run it
(`patch -p1 --dry-run < …` from `~/projects/fluxer`); where a hunk does not apply, make the change
it describes by hand.

What it changes, and why:

- **`replicas: 1` and `strategy: {type: Recreate}`** for the gateway deployment. A rolling update
  would run two gateway pods side by side; with clustering on they hand sessions over, and the
  fork's activities do not cross nodes (a session moved to the new pod would lose its activity
  until the client's next op 3). Recreate also means the old pod stops before the new one starts:
  a short window with no gateway, which the single restart costs anyway.

Checked by eye, not in the patch (the manifest's current lines are unknown):

- **`FLUXER_GATEWAY_CLUSTER_ENABLED`** unset or `"false"` (false is the default; change a `"true"`).
  Leave `FLUXER_GATEWAY_CLUSTER_DISCOVERY_*`, `FLUXER_GATEWAY_CLUSTER_STATIC_PEERS`,
  `FLUXER_GATEWAY_BOUNCER_*` and `FLUXER_GATEWAY_ROLE` unset (`FLUXER_GATEWAY_ROLE=bouncer` would
  start the bouncer program instead of the gateway).
- **Port 8082** (optional): `FLUXER_GATEWAY_STATUS_PORT`, default 8082, serves `/_status` and
  `/_metrics`. Add a container port only if something will scrape it.

What stays the same (checked against the old base's Erlang gateway, `ee34297dc`):

- The websocket and `/_health`, `/_health/ready`, `/_health/drain`, `/_health/undrain` on
  `FLUXER_GATEWAY_PORT` (both gateways default to 8771; the manifest's value stays). The image
  still ships `curl` and `bash`, so an exec probe of either kind keeps working.
- `FLUXER_ERLANG_COOKIE` (or `FLUXER_ERLANG_COOKIE_FILE`) is required as before;
  `FLUXER_ERLANG_DIST_PORT` (8081), `FLUXER_ERLANG_NODE_NAME`, the scheduler variables, the
  API, NATS and RPC-token variables keep their names and meaning. User 65532, entrypoint
  `/opt/fluxer_gateway/bin/docker_entrypoint.sh`.
- No new secret, volume, Service or outbound host.

What changed in the image, to check in the manifest by eye:

- **epmd is off** (`-start_epmd false`): port 4369 is no longer used. A Service or NetworkPolicy
  entry for it is harmless and can go later.
- **The entrypoint writes to `/tmp`** (`FLUXER_GATEWAY_RUN_DIR`: the rendered `vm.args`, the node
  name file, `erl_crash.dump`). If the gateway pod sets `readOnlyRootFilesystem: true`, mount an
  `emptyDir` at `/tmp`. The Erlang image wrote under `/opt/fluxer_gateway`.
- **New, optional variables**: `FLUXER_GATEWAY_STATUS_PORT`, `FLUXER_GATEWAY_DRAIN_DEADLINE_MS`
  (default 600000: the longest a drain started by `/_health/drain` may take; keep the pod's
  `terminationGracePeriodSeconds` as it is unless a preStop hook calls the drain),
  `FLUXER_ERLANG_CONNECT_ALL`,
  `FLUXER_GATEWAY_POOL`, `FLUXER_GATEWAY_TEMPLATE_HASH`, `FLUXER_GATEWAY_SYS_CONFIG`.
- **No longer read** (harmless if still set): `FLUXER_GATEWAY_GUILD_PIN_KEEPER_*`, `FLUXER_EPOCH`,
  `FLUXER_PUBLIC_SCHEME`, `FLUXER_ENV`.

## 3. Apply

Together with step 4 of `DEPLOY-upstream-2026-12-08.md`, adding the gateway to the list:

```sh
cd ~/projects/fluxer
patch -p1 --dry-run < <fork>/.forgejo/k8s-changes-gateway-gleam.patch   # then without --dry-run
scripts/pin-images.sh "$TAG"
diff -ru k8s.bak-$STAMP-pre-upstream-1208 k8s
kubectl apply -f k8s/40-svc.yaml -f k8s/50-core.yaml
kubectl -n fluxer rollout status deployment gateway --timeout=10m
```

- Check: the diff shows the gateway image at `:$TAG` (with the other fork images),
  `strategy: {type: Recreate}` and one replica on the gateway deployment.
- Check: `kubectl -n fluxer get pods -l app=gateway` shows one pod, Running, no restarts;
  `kubectl -n fluxer logs deploy/gateway --since=10m | grep -iE 'error|crash'` shows nothing
  unexpected (the gateway logs "Gateway listening on 0.0.0.0:<port>" when ready).

## 4. Checks (with Flaxative)

1. READY lists the eight features (nine once preset banners merge): in Flaxative's debug log or the
   web app's gateway inspector, `gateway_features` is `presence_activities, member_cosmetics,
   game_icons, personal_nameplates, flag_banners, guild_tags, nameplate_switches_external,
   unread_counts`, and neither `enabled_gateway_features` nor `disabled_gateway_features` is there.
2. Play a soundboard sound in a voice channel: every listener hears it.
3. From a second account, change a name banner and a community tag while the first account sits
   in a large community without opening it (a passive session): the first sees both change.
4. Start a Steam game: a second account sees "Playing …" with the icon and cover.
5. The community rail shows unread numbers.
6. `kubectl -n fluxer logs deploy/gateway --since=1h | grep -c steam_app_id` prints `0`.

## 5. Rollback

**All fork images back to the pre-sync tags together** (gateway `2026.1120.185209-sb.7ee00f0f0`),
manifests back to the pre-sync ones (`k8s.bak-<stamp>-pre-upstream-1208`, which also undoes the
gateway patch). No mixed state is a supported rollback target: the Erlang gateway against the
synced API is expected to work but was never run, and the Gleam gateway against the pre-sync API
was never examined. The gateway holds no data: no migration to undo. The API's rollback rules are
in `DEPLOY-upstream-2026-12-08.md` section 7.

## 6. In production

Read back on 2026-12-10 with `kubectl -n fluxer get deployment gateway` and the pods' `imageID`
(read-only): the gateway deployment has `replicas: 1` and `strategy: Recreate`. Every fork image
runs tag `2026.1208.185402-sb.0e0c8a760` (`main` at `0e0c8a760`, channel-name emoji on top of the
Gleam gateway deploy):

| Image (`registry.forked.io/charles/…`) | Digest |
| --- | --- |
| `fluxer-api` (api and worker) | `sha256:2eb7ac4c646554ec8300b26c69f01c223b975b0ecfc18161127aa6f43472528d` |
| `fluxer-gateway` | `sha256:414282e658ef70a4f4ced262530588693dddc7b1a739e15a12b70c9751236ad2` |
| `fluxer-media-proxy` | `sha256:2d718cab4f3f4459f8b5571ac9a88c5d2142e3e700521482d143566b2890d8da` |
| `fluxer-app-proxy-self-hosted` | `sha256:399d1ef891339c68d46fd7800c195c35463fca940763c720d2a5ca42fffcd256` |
| `fluxer-admin` | `sha256:419b586636948c5b0a69d42c679f48c29227d2113e9edf989d51db4ed2ce538d` |

## Checks run on the branch (by the agents)

- Whole gateway suite (`scripts/gleam.sh test`, no filter) in the toolchain image built from the
  gateway Dockerfile's build stage (Erlang 29.1.3, Gleam 1.19.2, Rust 1.100.1): 2004 passed, no
  failures (upstream's 1866, all still there, plus the fork's 138). Spec §13.3.
- Bouncer packages (`bouncer_proto`, `bouncer`): `gleam build --warnings-as-errors` and
  `gleam test`, 16 and 69 tests, pass.
- `scripts/gleam.sh build --warnings-as-errors` from a clean package build: passes.
  `gleam format --check` on every Gleam source directory: clean.
- The API side of the contract (`GatewayPortContract.test.ts`) and the fork's gateway tests against
  the same fixtures (`packages/constants/fixtures/gateway_port/`).
- Not run: the image against a copy of the instance with Flaxative pointed at it (optional, before
  deploy), anything against `fluxer.forked.io`.
