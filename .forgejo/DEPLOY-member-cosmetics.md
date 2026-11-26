# Deploying member cosmetics (name banners and name fonts)

For Charles to run himself. Nothing here has been run by an agent: no image pushed to the
cluster, no manifest changed in `~/projects/fluxer`, no `kubectl` command run.

What ships: the server half of charles/fluxer-native sub-project 15 ("Member cosmetics"),
branch `feature/member-cosmetics` of `charles/fluxer`, cut from `main` at `a654f1286`
(the tag running now, `2026.1120.185209-sb.a654f1286`).

- API and worker: the cosmetics routes, the optional `cosmetics` key on member objects, the
  `GUILD_NAMEPLATES_UPDATE` event, the clearing and "set everywhere" jobs, the admin routes,
  `features.member_cosmetics: true` in `/.well-known/fluxer`.
- Gateway: the `GUILD_NAMEPLATES_UPDATE` atom and `member_cosmetics` in READY
  `gateway_features`.
- Media proxy: `nameplates/…` images and raw `cosmetic-fonts/…` files.
- Admin panel: the fork now builds `fluxer-admin` (a "Cosmetics" page and a guild "Banners"
  tab). Until now the cluster ran upstream's admin image.
- App proxy (web app): rebuilt from the same commit; no cosmetics UI in the web app.

Docs: `fluxer_docs` pages "Member cosmetics" (HTTP API) and "Admin cosmetics" (Admin API).

## 0. Images (done by the orchestrator, not by you)

Once the last task PR is merged into `feature/member-cosmetics`, the orchestrator dispatches
the image build once on that branch, from inside `~/src/fluxer-native`:

```sh
tools/fj.sh POST /repos/charles/fluxer/actions/workflows/build-images.yaml/dispatches \
  '{"ref":"feature/member-cosmetics","inputs":{"images":""}}'
```

- Empty `images` builds all five: `api` (also the worker), `gateway`, `media-proxy`,
  `app-proxy-self-hosted`, `admin`, pushed as
  `registry.forked.io/charles/fluxer-<image>:2026.1120.185209-sb.<sha9>`, where `<sha9>` is
  the first nine characters of the branch head the run checks out.
- The moving `:soundboard` tag is pushed only when `GITHUB_REF` is `refs/heads/main`
  (`.forgejo/workflows/build-images.yaml`, checked by `.forgejo/tests/build_images_workflow.test.sh`),
  so a branch build leaves it on the `a654f1286` images. Check it after the run:

  ```sh
  for i in api gateway media-proxy app-proxy-self-hosted; do
    docker buildx imagetools inspect registry.forked.io/charles/fluxer-$i:soundboard | grep -m1 Digest
    docker buildx imagetools inspect registry.forked.io/charles/fluxer-$i:2026.1120.185209-sb.a654f1286 | grep -m1 Digest
  done
  ```

  Each pair must print the same digest. (`fluxer-admin:soundboard` should not exist at all.)
- If the run dies at bootstrap with an empty log (a known quirk of this runner), dispatch it
  once more. If the runner cannot reach the registry, the README "Upgrading" step 1 fallback
  applies: build and push from a workstation with the same `docker build` arguments.
- The first full typecheck of the web app happens inside this build: the agents' machine has no
  wasm target, so `pnpm typecheck` could not finish there (see "Known gaps").

The orchestrator appends the tag and the five image digests here:

| Image | Tag | Digest |
| --- | --- | --- |
| api | *(to be filled)* | |
| gateway | | |
| media-proxy | | |
| app-proxy-self-hosted | | |
| admin | | |

Below, `TAG` is that tag: `TAG=2026.1120.185209-sb.<sha9>`.

## 1. Merge (or deploy the branch tag)

Either merge the PR `feature/member-cosmetics` into `main` on `charles/fluxer` (a push to `main`
builds again and moves `:soundboard`; you would then deploy that new `main` tag instead), or
deploy the branch tag from step 0 as it is. The images are the same code either way.

- Check: the PR shows merged, or you have the tag from the table above.
- Clients: nothing changes yet.

## 2. Back up

```sh
cd ~/projects/fluxer
STAMP=$(date +%Y%m%d-%H%M)
cp -a k8s k8s.bak-$STAMP-pre-cosmetics
cp -a scripts/pin-images.sh k8s.bak-$STAMP-pre-cosmetics/pin-images.sh.orig
kubectl -n fluxer exec deploy/postgres -- pg_dump -U fluxer -Fc fluxer \
  > backups/fluxer-pg-$STAMP-pre-cosmetics.dump
```

- Check: `ls -la backups/ | tail -2` shows a dump of a size close to the last one
  (`fluxer-pg-20261121-1510-pre-sync-2026-11-20.dump`), and `k8s.bak-…-pre-cosmetics/` exists.
- No SeaweedFS copy is needed: nothing changes in its version or layout; new objects are only
  added under `nameplates/` and `cosmetic-fonts/`.
- Clients: nothing changes.

## 3. Patch the manifests and pin the images

```sh
cd ~/projects/fluxer
patch -p1 --dry-run < ~/src/fluxer-activities/.forgejo/k8s-changes-member-cosmetics.patch
patch -p1 < ~/src/fluxer-activities/.forgejo/k8s-changes-member-cosmetics.patch
scripts/pin-images.sh "$TAG"
diff -ru k8s.bak-$STAMP-pre-cosmetics k8s   # STAMP from step 2
```

(Read the patch from a clone of `charles/fluxer` at the deployed commit; `~/src/fluxer-activities`
is one, after `git fetch` and a checkout of `feature/member-cosmetics` or `main`.)

The patch moves `admin` from the upstream list to the fork list in `scripts/pin-images.sh`, points
`k8s/50-core.yaml`'s admin container at `registry.forked.io/charles/fluxer-admin` and gives the
admin pod the `forked-registry-pull` secret the other fork images already use.

- Check: the dry run prints `patching file …` for `k8s/50-core.yaml` and `scripts/pin-images.sh`
  and no `FAILED` hunk.
- Check: `pin-images.sh` prints `<image>  fork  $TAG` for api, gateway, media-proxy,
  app-proxy-self-hosted and admin.
- Check: `pin-images.sh` also re-pins every upstream image (snowflakes, users, gifs, messages,
  unfurl, push, static) to the **current** `v1` digest and prints each one's source revision. In
  the `diff`, the upstream `image:` lines should be unchanged. If one changed, upstream's `v1`
  has moved since the last sync: either keep the old digest (copy that line back from
  `k8s.bak-…-pre-cosmetics/`) or accept it only if its printed revision is `5663cb58d` or a
  later commit that does not touch that service.
- Check: `grep -n 'image:' k8s/50-core.yaml` shows `$TAG` on api, worker, gateway, media-proxy,
  app-proxy and admin, and no `UNPINNED` left.
- Clients: nothing changes (files only).

## 4. Apply

Do **not** use `scripts/apply.sh`: it runs `scripts/gen-secrets.sh`, which regenerates secrets.
No secret changes in this release.

```sh
cd ~/projects/fluxer
kubectl apply -f k8s/50-core.yaml
# only if step 3's diff changed an upstream image line in 40-svc.yaml:
# kubectl apply -f k8s/40-svc.yaml
for d in api worker gateway media-proxy app-proxy admin; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

The plan also lists `scripts/upgrade.sh` (restart every Fluxer deployment) after the apply. It is
not needed: every changed deployment gets a new immutable tag, so the apply already rolls it, and
`upgrade.sh` would restart the gateway a second time (a second reconnect for every client). Run it
only if a deployment did not roll.

- Check: every `rollout status` ends with `successfully rolled out`, and
  `kubectl -n fluxer get pods` shows no `CrashLoopBackOff` or `ImagePullBackOff` (an admin
  `ImagePullBackOff` means the pull secret line of the patch is missing).
- Check: `kubectl -n fluxer logs deploy/api --since=10m | grep -ciE 'error|fatal'` is no higher
  than usual, and `kubectl -n fluxer logs deploy/worker --since=10m | tail` shows the worker
  started its task loop.
- Clients, while it rolls (a minute or two):
  - The gateway restart closes every websocket. Flaxative, the web app and the desktop app
    reconnect and resume or re-identify by themselves; voice calls in progress drop and must be
    rejoined.
  - The web app is served by the new app-proxy; open tabs keep the old bundle until reloaded.
    The web app has no cosmetics UI either way.
  - The API answers from old and new pods for a moment. Nobody can use cosmetics yet (no client
    has the UI), so nothing depends on which pod answers.
- Clients, once it is done:
  - `/.well-known/fluxer` says `features.member_cosmetics: true`, and READY lists
    `member_cosmetics` in `gateway_features`. A Flaxative build with the cosmetics client tasks
    turns its cosmetics UI on from these; today's builds ignore them.
  - Member objects carry `cosmetics` only once someone wears something, which nobody can until
    the client half ships or an admin uploads a banner and a test account wears it through the
    API. Clients that do not know the key ignore it.

## 5. Database

Production runs the **Postgres key-value backend** (`FLUXER_DATABASE_BACKEND=postgres` in
`k8s/10-config.yaml`): every Cassandra-shaped table is rows of one key-value table
(`table_name`, `partition_key`, `row_key`, `row_data jsonb`). **There is no schema step and no DDL.** Spec §9
step 4 (Cassandra CREATE/ALTER at start) does not apply. `ensurePostgresKvSchema` runs at API
start as it always has and changes nothing for this release.

What the first writes create (rows only, under new `table_name` values):

| Written by | Creates |
| --- | --- |
| The first banner upload (community or admin) | rows in `guild_nameplates` and `guild_nameplates_by_id`, and an object `nameplates/{id}/{hash}` in the media bucket |
| The first font upload (admin) | a row in `cosmetic_fonts` and an object `cosmetic-fonts/{id}/{hash}.{ttf,otf}` |
| The first wear | the fields `nameplate_id`, `nameplate_hash`, `nameplate_source_guild_id`, `name_font_id`, `name_font_hash` on that `guild_members` row, and rows in `nameplate_wearers` / `font_wearers` |
| The first blocklist edit | the field `nameplate_blocklist` on that `guilds` row |
| The first "set everywhere" | Valkey keys `cosmetics:everywhere:…` (expire after 24 hours) and a worker job |

Rows written before this release have none of these fields; the new code reads a missing field
as "none", and a member write that does not touch cosmetics keeps what is stored.

- Check: nothing to run. Optionally, after step 6's test upload:
  `kubectl -n fluxer exec deploy/postgres -- psql -U fluxer fluxer -c "select table_name, count(*) from <kv table> where table_name like '%nameplate%' group by 1"`
  (the key-value table's name is the one `ensurePostgresKvSchema` created; look it up with `\dt`).

## 6. Check the feature

In a browser (admin panel at `https://fluxer.forked.io/admin`):

1. **Limits**: the instance limits page lists `max_guild_nameplates` (20),
   `nameplate_upload_max_size` (4194304) and `feature_member_cosmetics` (1) with their defaults.
2. **Cosmetics page**: the sidebar shows "Cosmetics" (you need `cosmetics:list`; an account
   with `*` has it). It opens and lists no banners and no fonts.
3. Optional end-to-end: upload a still PNG of at least 320x64 as an instance banner. It appears
   with a preview served from `https://fluxer.forked.io/media/nameplates/…`. Delete it again
   (it is hidden at once; the worker removes the image shortly after).
4. A guild's detail page has a "Banners" tab (needs `asset:purge`), empty for now.

From a shell:

```sh
curl -s https://fluxer.forked.io/.well-known/fluxer | python3 -c 'import json,sys;print(json.load(sys.stdin)["features"].get("member_cosmetics"))'
```

prints `True`.

- Clients: unchanged from step 4.

## 7. Rollback

Back to what runs now: fork images `2026.1120.185209-sb.a654f1286` and upstream's admin
`ghcr.io/fluxerapp/fluxer-admin:v1@sha256:5a40bc48e49d79edc48723e9523b43bcca2996970708e7a67069416209591fe8`.

```sh
cd ~/projects/fluxer
BAK=k8s.bak-<stamp>-pre-cosmetics          # the folder step 2 made
cp -a $BAK/pin-images.sh.orig scripts/pin-images.sh
cp -a $BAK/*.yaml k8s/
kubectl apply -f k8s/50-core.yaml          # and k8s/40-svc.yaml if step 4 applied it
for d in api worker gateway media-proxy app-proxy admin; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

- Check: `grep -n 'image:' k8s/50-core.yaml` shows `…-sb.a654f1286` and the ghcr admin digest;
  `/.well-known/fluxer` no longer has `member_cosmetics`.
- Data: nothing to undo. The old code ignores the new logical tables and the extra jsonb fields.
  An old-code write of a member or guild row may drop that row's cosmetics fields; if you
  deploy again later, those choices are gone and the wearer index rows that pointed at them are
  removed by the next clearing job that meets them. Restore the step 2 dump only if the old
  code misbehaves on rows the new code wrote (not expected).
- Clients: another gateway reconnect. Flaxative turns its cosmetics UI off again (READY no
  longer lists the feature) and sends no cosmetics request.

## Known gaps

- **A wear racing a block or a delete** on the single-community route can leave a member
  wearing a banner that was just blocked in that community (or just deleted) until something
  else clears it. The window is one request long. Follow-up charles/fluxer-native#1453.
- **The web client is not typechecked on the build machine.** The agents' machine has no wasm
  target, so `pnpm typecheck` stops at `fluxer_app`'s wasm codegen; every other project was
  typechecked. The first CI image build (app-proxy) is the web app's first full typecheck on
  this branch. The branch changes one `fluxer_app` file (three audit-log presenter entries for
  actions 133-135); a plain `tsc --noEmit` there, without the generated files, reports only
  missing generated modules (wasm, Lingui, colours, masks) and nothing in that file.
- **Animated APNG banners are refused** (`INVALID_IMAGE_FORMAT`): libvips reads only an APNG's
  first frame, so the server cannot convert one. Animate with GIF or WebP; a still APNG is
  accepted.
- **A disabled font is hidden, not removed from members.** `PATCH /admin/cosmetics/fonts/{id}`
  with `available: false` leaves the member rows as they are and leaves the font out of member
  objects sent afterwards. No `GUILD_MEMBER_UPDATE` is sent, so clients keep drawing it for
  members they already have until they get those members again. Deleting the font clears it
  from everyone (with an update per member).
