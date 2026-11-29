# Deploying game covers (and the name banner changes riding with them)

For Charles to run himself. Nothing here has been run by an agent: no image pushed to the cluster, no
manifest changed in `~/projects/fluxer`, no `kubectl` command run, and no request sent to Steam or to
`fluxer.forked.io`. Steam answers and pictures used by the tests were recorded beforehand
(`fluxer_api/src/api/game_icons/tests/fixtures/README.md`).

What ships, on branch `feat-game-covers` of `charles/fluxer`, cut from `main` at `79ed866db`:

1. **Game covers** (charles/fluxer-native#1523): with a Steam game's icon the instance also stores the top
   square of the game's library capsule (its 2:3 box art) as a 128x128 WebP. The activity's `icon` object
   gains an optional `cover` (16 hex), served at `{media}/game-icons/steam/<cover>.webp`.
2. **Name banner limits and quality**: stored banners up to 5 MiB (was 1.5 MiB), uploads up to 8 MiB by
   default (was 4 MiB), banners encoded at WebP quality 95 (was 85).
3. **Stored stills of animated banners**: an animated banner's first frame is stored beside it at upload,
   so the media proxy serves the still URL as a plain read; a one-off admin backfill does the same for
   banners stored before.

Read `DEPLOY-game-icons.md` first: everything there about budgets, egress, the feature switch and the admin
routes still holds. This file only says what changes.

## What changes, per image

| Image | Changes | Needed? |
| --- | --- | --- |
| api (also runs the worker) | covers in the Steam fetch (written after the icon, so a slow cover never costs the icon; a first validation waits for the cover at most `GAME_COVER_VALIDATION_WAIT_MS` = 600 ms, within its 1.5 s budget), the `game_icons` row and the icon object; cover blobs retired, swept, blocked; banner limits, quality 95, stored stills (upload and every deletion path); the stills backfill routes and the worker task `backfillNameplateStills` | yes |
| gateway | passes the API's `icon.cover` through, sanitised (16 lowercase hex, else left out; the icon is kept) | yes, **before the api** (see Order) |
| media-proxy | game picture `size` 16..128 (was 16..64); a banner still it makes (frame one of an animation, or a smaller `size`) is encoded at WebP quality 95 (was 85; a `quality` in the URL still wins); a still request for a banner reads the stored still when there is one and the animation is still stored | yes, first |
| admin | `NAMEPLATE_UPLOAD_MAX_BYTES` 8 MiB (and the form body limit made from it), "at most 8 MB" texts, regenerated `openapi-admin.json` (covers, backfill routes) | yes, for 8 MiB instance banner uploads from the panel |
| app-proxy-self-hosted | nothing in `fluxer_app` uses the changed constants | no behaviour change |

As before, `scripts/pin-images.sh` pins all five fork images to one tag, so build all five
(`build-images.yaml`, empty `images`).

## Database

Production runs the **Postgres key-value backend**: **no DDL, no schema step**. `game_icons` rows gain four
columns written by the new API only: `cover_hash`, `steam_cover` (Steam's file name, to notice a change),
`retired_cover_hash`, `retired_cover_at`. Rows stored before have none of them; the API reads them as null.
Upserts merge on this backend, so an old API writing a row leaves the new columns as they were. Nothing
changes in the banner tables. New KV keys: `nameplate_stills_backfill:{progress,lock,trigger}` (the progress
expires after 90 days). New bucket objects: `game-icons/steam/<cover>` (same family as icons) and
`nameplate-stills/<banner id>/<digest>`.

## Order: media-proxy, then gateway, then api and worker

- **Gateway before api.** An old gateway keeps an `icon` only when it has exactly `source` and `hash`, so an
  icon with a `cover` from a new API is **dropped whole** by an old gateway: while a new API sits behind old
  gateway pods, Steam games lose their icon on activities validated then. `kubectl apply` of the whole file
  rolls everything at once; that window is the rollout itself, and the next activity change after the
  gateway has rolled brings the icon back. To avoid it, roll the gateway first.
- **Media-proxy first**, as for game icons: an old proxy clamps `size` to 64 (a cover asked at 128 answers
  64) and makes banner stills at quality 85.

| Pods running | Effect |
| --- | --- |
| new api, old gateway | icons with a cover are dropped by the gateway (no icon) until it rolls; icons without a cover pass |
| old api, new gateway | no cover anywhere; icons as before |
| new api, old media-proxy | covers stored and served; `?size=128` answers 64; stored banner stills ignored (stills cut from the animation as before) |
| old api/worker, new media-proxy | banner stills of new uploads exist only if a new api stored them; an old api's banner deletion removes the animation only, and the proxy then answers 404 for the still too (it serves a stored still only while the animation exists); the leftover still stays in the bucket |
| old worker, new api | an old worker's game icon refresh keeps the cover columns as they were (merge); an old block hides the icon and the cover (`refOf` needs `ok`) but leaves `cover_hash` and the cover blob: the next new sweep clears it and queues the blob's deletion; an old sweep or deletion-queue run does not count covers as in use, so a cover queued for deletion (blocked, retired) is deleted unchecked, and a cover two apps share can go missing until the other app's next refresh (rare: shared covers are a demo and its game); `backfillNameplateStills` jobs are not delivered to an old worker |
| any client | old clients ignore `cover`; nothing else in the icon object changed and there is no new capability flag |

## Checks after deploy

Only once every `rollout status` reports `successfully rolled out`.

1. **Covers.** After a Steam game is played (a new one, or one whose stored icon is due its 30-day check):

   ```sh
   curl -s -H "Authorization: $ADMIN_AUTH" "$API/v1/admin/game-icons?state=ok&limit=50" \
     | python3 -c 'import json,sys;[print(r["app_id"],r["hash"],r["cover"]) for r in json.load(sys.stdin)]'
   curl -sI "$MEDIA/game-icons/steam/$COVER.webp?size=128" | grep -iE '^(HTTP|content-type|cache-control)'
   ```

   A row gets a `cover` a moment after its icon. The first activity of a new game carries it too when it was
   written within 600 ms of the icon (and inside the 1.5 s validation budget), otherwise the icon only and the
   next activity update the cover too; the cover answers `200`, `image/webp`, `public, max-age=31536000`, and decodes to
   128x128. Rows stored before this release get their cover at their next refresh (at most 30 days; the
   hourly pass and players' validations refresh due rows), not at once.
2. **Logs:** `Fetched game icon` lines now carry `cover: true|false` (the cover kept at the icon's write), and a
   `Fetched game cover` line follows when a cover was fetched; `Game cover not stored` (info) names the
   reason (`dimensions`, `format`, `too_large`, `nsfw`, `transport`) with the app id only. Never a user id.
3. **Banners:** upload a still and an animated banner above 1.5 MiB (up to 8 MiB) from the web client or the
   admin panel; both are stored. The still URL of the animated one (`/nameplates/{id}/{digest}.webp`, no
   `animated=true`) answers the same headers as before and its body equals the object at
   `nameplate-stills/{id}/{digest}` in the bucket. Community banner uploads are now limited to 20 per user per
   10 minutes across all communities (`user:nameplate:upload`), on top of 10 per user per community.

## Post-deploy step: backfill the stills of older banners

Once the **worker** runs the new image (an old worker never receives the job):

```sh
curl -s -X POST -H "Authorization: $ADMIN_AUTH" "$API/v1/admin/cosmetics/nameplate-stills/backfill"
# {"accepted":true,"progress":{"state":"running",...}}
curl -s -H "Authorization: $ADMIN_AUTH" "$API/v1/admin/cosmetics/nameplate-stills/backfill"
# repeat until "state":"done"; total = done + skipped + failed
```

It needs `cosmetics:update` (the trigger) and `cosmetics:list` (the progress), as the other admin banner
routes. It walks every banner (instance, every community's, personal) 25 at a time with a pause after each
animated banner, in the worker's batch lane. Calling it again while it runs answers `accepted: false`; after
it is done, calling it again walks once more and skips everything. If the worker restarts mid-run and the
progress stops moving for 5 minutes, call the POST again: it resumes where it stopped. A page that finds
another page holding the lock is delivered again later by the worker; on its last delivery the run ends
`"state":"failed"` (so it never shows `running` with no job alive): call the POST again to start over. `failed` banners keep
the extraction path; the worker log line `A name banner still could not be backfilled` says why (no ids in
any backfill log line). Without the backfill nothing breaks: the proxy keeps cutting stills from the
animation for every banner that has no stored still.

## Name banner limits

- Stored banners up to **5 MiB** (`NAMEPLATE_STORED_MAX_BYTES`), uploads up to **8 MiB** by default
  (`nameplate_upload_max_size`; an instance that set its own value in a limit rule keeps it). An 8 MiB
  picture is about 10.7 MiB of JSON as a base64 data URL; the API's per-route body limit for every banner
  route is now about 11.7 MiB (from the asset policy), the schema's base64 cap is 100 MiB, the media proxy's
  internal body cap is far above.
- **Outside the repo:** any body size limit on the edge in front of the API (the production Caddy in
  `~/projects/fluxer`, any CDN or WAF in front of it) must allow about 12 MiB on `/v1/guilds/*/nameplates`,
  `/v1/users/@me/nameplates*` and `/v1/admin/cosmetics/nameplates`. The repo's own Caddyfiles (helm,
  self-hosting) set none. Check yours before telling people they can upload 8 MiB.
- **Flaxative builds older than the client change refuse banners above 1.5 MiB** when they load them: they
  show no banner for that member. Newer builds show it.
- **Stored banners are not re-encoded**: banners uploaded before keep their quality 85 and their size; only
  new uploads are at quality 95 (and are larger for it).

## Rollback

Re-pin the previous tag and apply, as for every release. What really happens:

- **Covers:** the `game_icons` cover columns stay and are ignored by the old code; old gateways drop
  nothing, as the old API sends no cover. Cover blobs stay in the bucket. The old sweep collects blob
  candidates without knowing covers: a retired or displaced cover candidate is deleted after its 7 days, which
  is right, but a candidate another row serves as a cover can be deleted too; after a later roll forward such a
  cover answers 404 until that row's next refresh, which notices the missing blob and fetches it again. The old
  deletion queue deletes a queued cover unchecked, as it does icons (`DEPLOY-game-icons.md` step 10).
- **Banner limits:** banners stored above 1.5 MiB stay stored and are served; the old API refuses new ones
  above the old limits again (an `nameplate_upload_max_size` above 4 MiB set in a rule is still read; the old
  route body limit is about 6.3 MiB).
- **Stored stills:** the old proxy has no route for `nameplate-stills/` and never reads it: it cuts stills
  from the animation again. No old code lists that prefix or deletes by prefix, so nothing serves or
  mis-deletes a stored still; but the old API's deletions remove only the animation, so stills of banners
  deleted while rolled back are **left in the bucket** (never served: a new proxy after a roll forward serves
  a stored still only while its animation exists). They are small (one 640x128 WebP each); delete them by
  hand if you care: a `nameplate-stills/{id}/{digest}` whose `nameplates/{id}/{digest}` is gone is garbage.
- Backfill jobs queued before a rollback are not delivered to the old worker; the progress key stays and a
  later roll forward resumes from it after its 5 minutes (call the POST again).
