# Deploying game icons

For Charles to run himself. Nothing here has been run by an agent: no image pushed to the
cluster, no manifest changed in `~/projects/fluxer`, no `kubectl` command run, and no request
sent to Steam or to `fluxer.forked.io`.

What ships: the server half of game icons (charles/fluxer-native#1502, spec
`docs/superpowers/specs/2026-11-28-fluxer-native-game-icons-design.md` in charles/fluxer-native),
branch `feat-game-icons` of `charles/fluxer`, cut from `main` at `6f3713f15`. A "Playing"
activity whose client sends the Steam app id gets the game's icon, which the instance looks up
on Steam once per game, re-encodes, stores and serves from its own media host. Viewers get only
`icon: {source: "steam", hash}`; the app id is never republished.

Docs: `fluxer_docs` pages "Game icons" (HTTP API) and "Admin game icons" (Admin API), and the
activity object in the gateway pages.

## What changes, per image

From `git diff origin/main...feat-game-icons --stat`:

| Image | Changes | Needed? |
| --- | --- | --- |
| api (also runs the worker) | `game_icons` table, Steam fetcher and encoder, icon service, `icon` in validated activities, `feature_game_icons`, `features.game_icons` in discovery, `disabled_gateway_features`, `POST /game-icons/steam/lookup`, the admin list/block/unblock routes; worker tasks `refreshGameIcon`, `refreshDueGameIcons` and `sweepGameIcons`, the hourly cron `refreshDueGameIcons` (at minute 40) and the daily cron `sweepGameIcons` (04:30 UTC), and the `game-icons/` branch of the asset deletion queue | yes |
| gateway | keeps a client's `steam_app_id` for the validation RPC, publishes the API's `icon`, never republishes the app id; `game_icons` in READY `gateway_features`; crash reports redact activities | yes |
| media-proxy | serves `game-icons/steam/<16 hex>.webp` (16-64 px, never enlarged, one-year cache); `/_metadata` takes `follow_redirects: false`, which the API sets for every Steam image | yes |
| admin | only the regenerated `fluxer_admin/openapi-admin.json`, from which the panel's API client is generated at build time. No page uses the new routes | no behaviour change |
| app-proxy-self-hosted | nothing in `fluxer_app`; the web bundle picks up the new default limit key from `@fluxer/limits` and shows no icon | no behaviour change |

`scripts/pin-images.sh` pins every image in its `FORK_IMAGES` list (api, gateway, media-proxy,
app-proxy-self-hosted, admin) to the one tag you give it, so **all five images must exist under
that tag**: dispatch `build-images.yaml` with an empty `images` input (all five). Deploying the
admin and app-proxy images of this tag is harmless.

## 0. Images (done by the orchestrator, not by you)

The orchestrator dispatches `build-images.yaml` on `feat-game-icons` (`workflow_dispatch`, empty
`images`) and records the tag `2026.1120.185209-sb.<sha9>` and the digests here. The moving
`:soundboard` tag is pushed only from `refs/heads/main`, so a branch build leaves it alone. If the
run dies at bootstrap with an empty log, dispatch it once more.

| Image | Tag | Digest |
| --- | --- | --- |
| api | | |
| gateway | | |
| media-proxy | | |
| app-proxy-self-hosted | | |
| admin | | |

Below, `TAG` is that tag.

## 1. Merge (or deploy the branch tag)

Either merge the PR `feat-game-icons` into `main` on `charles/fluxer` (a push to `main` builds
again and moves `:soundboard`; deploy that new `main` tag then), or deploy the branch tag from
step 0 as it is. The images are the same code either way.

## 2. Back up

As for every release (README "Upgrading"): `cp -a k8s k8s.bak-$STAMP-pre-game-icons` and a
`pg_dump` into `backups/` with `umask 077`. Nothing in this release rewrites existing data; the
dump is only for a rollback that misbehaves.

## 3. Pin and apply

```sh
cd ~/projects/fluxer
grep -n 'FORK_IMAGES=' scripts/pin-images.sh   # api gateway media-proxy app-proxy-self-hosted admin
scripts/pin-images.sh "$TAG"
diff -ru k8s.bak-$STAMP-pre-game-icons k8s     # only the fork image lines should change
kubectl apply -f k8s/50-core.yaml
for d in api worker gateway media-proxy app-proxy admin; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

- Do **not** use `scripts/apply.sh`: it runs `scripts/gen-secrets.sh`, which regenerates
  secrets. This release adds no secret, no config variable and no manifest change.
- `scripts/upgrade.sh` (restart every deployment) is not needed after the apply: every changed
  deployment gets a new tag, so the apply rolls it. Run it only if a deployment did not roll; it
  restarts the gateway a second time.
- If the upstream `image:` lines change in the diff, upstream's `v1` has moved since the last
  sync; handle it as in `DEPLOY-member-cosmetics.md` step 3.
- Clients: the gateway restart closes every websocket; clients reconnect by themselves, and
  voice calls in progress drop and must be rejoined.

### Order: roll media-proxy first

**Roll media-proxy first**, then the others. An old media proxy ignores `follow_redirects`, so a
new API in front of it would have its Steam image fetches follow redirects (each hop still checked
by the proxy's public network policy, the image still re-encoded, and scanned if an NSFW endpoint
is configured), and an icon URL it is asked for answers 404 (`no-store`, so nothing caches it).
`kubectl apply` rolls every deployment at once, so if you apply the whole file, check
`rollout status deployment media-proxy` first and only then trust the icons; if you roll by hand,
media-proxy goes first.

The other halves tolerate each other while pods of both versions run:

- An old gateway drops `steam_app_id` from a client's activity (unknown keys are not kept), so a
  new API never sees one and asks Steam nothing. A new gateway in front of an old API sends the
  id; the old API's schema strips it, so again no icon and no Steam request.
- A new API's `icon` reaching an old gateway is dropped by the old parser; old clients ignore
  `icon` anyway.

## 4. Database

Production runs the **Postgres key-value backend** (`FLUXER_DATABASE_BACKEND=postgres`): **no
schema step and no DDL**. The first write creates rows under the new logical table `game_icons`
(partition `source`, row key `app_id`). The rows hold no user. Valkey gets keys
`game_icon:steam:<id>` (30 s single-flight lock), `game_icon_budget:*` (rate-limit counters, each
with an expiry) and the sorted set `game_icon:blob_candidates:steam`. The media bucket gets
objects `game-icons/steam/<hash>`.

## 5. What the server contacts (egress)

Only these three hosts, over HTTPS (port 443) only, never following a redirect (a 3xx is a
failed fetch):

| Host | What | Made by |
| --- | --- | --- |
| `api.steampowered.com` | `GET /IStoreBrowseService/GetItems/v1?input_json=…`, one per app id looked up | the **unfurl** service (`fetchExternal` over NATS) |
| `shared.fastly.steamstatic.com` | the icon image `/community_assets/images/apps/<app id>/<hash>.jpg` | the **media-proxy** (`/_metadata`) |
| `cdn.akamai.steamstatic.com` | the same image at the old path, only when the first host could not be reached | the **media-proxy** |

No URL from Steam's answer or from a client is ever fetched: each URL is built from the integer
app id, a checked 40-hex hash and these constants. Both services already reach the internet
(link previews), so nothing has to be opened today; if you ever add an egress firewall, these are
the hosts to allow for unfurl and media-proxy.

## 6. Steam budgets

Constants in `packages/constants/src/GameIconConstants.ts`, counted in Valkey across all API
processes:

- **Per instance:** at most 30 Steam requests per clock minute and 3,000 per UTC day. A first
  fetch (a game nobody on the instance has played yet) may use at most two thirds of each window
  (20 a minute, 2,000 a day), so new games cannot starve the refreshes of icons people already
  see. An empty budget leaves the game without an icon and retries it 10 minutes later.
- **Per user:** at most 20 games start a fetch in any sliding hour: games the instance has never
  seen, and re-checks (queued when the player's validation finds the row due) of games that had
  no icon or a failed fetch. More get no icon, or wait, until the hour has passed. Those re-checks
  are also charged to the first-fetch share, so an account cycling its own old games can neither
  pass its hour nor touch the third kept for refreshing stored icons.
- **Lifetimes:** a stored icon is checked again every 30 days, a game with no icon every 7 days, a
  failed fetch after 1 hour, doubling to 24 hours. An hourly pass queues at most 10 refreshes of
  due `ok` rows, most overdue first, to run at once (at most 30 Steam requests an hour, usually
  10; under a quarter of the day's budget); stored icons that are played are refreshed by the
  validations anyway. The daily sweep deletes `none`/`failed` rows nobody played for 90 days and
  replaced pictures 7 days after they were replaced.
- A validation waits at most 1.5 s for Steam; a slower fetch finishes in the background and the
  icon shows from the player's next activity change. On a cold connection (the first fetch after a
  pod start, or Steam slow to answer) the 1.5 s is often missed: viewers then see the glyph for
  the rest of that session of the first player of a game, and every later player gets the icon
  at once. Watch `duration_ms` in the `Fetched game icon` logs for the first days: if most first
  fetches take over 1.5 s, the budget is too short for this instance.
- **NSFW:** if an NSFW endpoint is configured for the media proxy
  (`FLUXER_NSFW_SERVICE_ENDPOINT`), every Steam image is scanned before it is stored and an image
  it flags is a failed fetch. If it is configured but down, the scan fails, the image is not
  stored (it is never stored unscanned) and the fetch counts as failed: the game gets no icon and
  is retried after 1 hour, doubling up to 24 hours, until the endpoint answers again. With no
  endpoint configured, images are not scanned.

## 7. Check the feature

Only once every `rollout status` has reported `successfully rolled out`.

1. **Limits page** (admin panel): `feature_game_icons` ("Game Icons") is listed, at 1.
2. **Discovery:**

   ```sh
   curl -s https://fluxer.forked.io/.well-known/fluxer | python3 -c 'import json,sys;print(json.load(sys.stdin)["features"].get("game_icons"))'
   ```

   prints `True`.
3. **A presence with a Steam game gets an icon.** With a Flaxative build that has the client half
   (it sends `steam_app_id` only when the server advertises `game_icons`), play a Steam game on
   one account and look at it from a second account: the member list and the profile popout show
   the icon within a few seconds (the first time a game is seen, it may need one activity change
   or a reconnect). Without such a client, the admin list shows nothing yet. Then:

   ```sh
   # API and MEDIA: endpoints.api and endpoints.media of /.well-known/fluxer
   # ADMIN_AUTH: the Authorization value of an admin session or an Admin API key with asset:purge
   curl -s -H "Authorization: $ADMIN_AUTH" "$API/v1/admin/game-icons?state=ok"
   ```

   lists the game with `state: "ok"` and a `hash`.
4. **The media URL serves a WebP:**

   ```sh
   curl -sI "$MEDIA/game-icons/steam/$HASH.webp" | grep -iE '^(HTTP|content-type|cache-control)'
   ```

   with `HASH` from step 3 shows `200`, `content-type: image/webp` and
   `cache-control: public, max-age=31536000`.
5. **Logs:** `kubectl -n fluxer logs deploy/api --since=10m | grep -i 'game icon'` shows fetch
   `Fetched game icon` lines with an app id, a state and `duration_ms`, and never a user id next to an app id. Within
   the hour, `kubectl -n fluxer logs deploy/worker | grep 'Queued game icon refreshes'` shows the
   hourly pass (at minute 40); the next morning, `grep 'Swept game icons'` shows the 04:30 UTC
   sweep.
6. Your checklist of spec §10 step 4 (second account sees the icon, an added non-Steam game shows
   the glyph, "Don't show" removes both, the limit at 0 brings the glyph back after a reconnect
   with no Steam request logged).

## 8. Admin controls

All need `asset:purge`, take an Admin API key or an admin session token, and are recorded in the
admin audit log. No panel page uses them yet (a follow-up); call them with `curl`.

- **List:** `GET /v1/admin/game-icons?source=steam&state=ok|none|failed|blocked` (state optional).
- **Block:** `DELETE /v1/admin/game-icons/steam/{app_id}` makes the row `blocked` (created if the
  game was never looked up): Steam is never asked about it again, new activities carry no icon,
  and the stored picture and its CDN copy are queued for deletion (kept if another game's row uses
  the same picture). It waits for a running fetch of that game; 503 with `Retry-After: 5` if that
  fetch never lets go within 35 s.
- **Unblock:** `POST /v1/admin/game-icons/steam/{app_id}/unblock` deletes a blocked row, so the
  next activity naming the game looks it up as new. Answers `{"unblocked": true}`, or `false`
  (nothing changed) when the row was not blocked.
- **A blocked picture another game shares stays served:** pictures are stored by content, so a
  demo and its game can share one. Blocking one app stops that app's icon, but the picture stays
  stored and served for the other app's row until that app is blocked too.
- **A blocked icon may stay visible for a while:** icon URLs have a one-year cache lifetime and
  never change, so a viewer's own cache and any shared cache (a CDN, a proxy) that already holds
  the picture keep it until it expires there. Other API processes may answer the old row from their
  in-memory cache for up to 10 minutes, and activities already published keep their icon until the
  player's activity changes.

## 9. Turning it off

Set `feature_game_icons` to **0 in every limit rule that mentions it**, including the stock
`premium` rule (filter: the `premium` trait) if your instance has one: rules with filters only
ever **raise** a value, so a 0 in the `default` rule alone is undone for anyone the `premium`
rule (which carries every stock default, 1 here) matches. Check with the limits page's rule list, then:

- discovery says `features.game_icons: false` and READY leaves `game_icons` out of
  `gateway_features` (clients stop sending app ids at their next connection);
- no Steam request is made at all: no lookup, no refresh, and the hourly pass queues nothing;
- `POST /game-icons/steam/lookup` answers 404 like an unknown route;
- activities already published keep their `icon` until that session's activity changes; stored
  pictures stay in the bucket and are served to anyone who has the URL.

**There is no per-user off switch for game icons.** A rule with a trait filter can only raise
`feature_game_icons`, never lower it, so a rule at 0 for some users' trait changes nothing for
them: they keep the value of the other rules (1 with the stock defaults). The only way to turn
icons off is 0 in every rule that mentions the key, as above, which turns them off for everyone.
(The reverse works: with 0 in every rule, a trait rule at 1 turns icons on for those users only;
READY then lists `game_icons` only in their `gateway_features`.)

## 10. Rollback

Re-pin the previous tag (`scripts/pin-images.sh <old tag>`, or copy the step 2 backup's yaml back)
and `kubectl apply -f k8s/50-core.yaml`. What really happens then:

- The `game_icons` rows, the Valkey keys (locks and counters expire by themselves) and the
  `game-icons/` objects stay, unused by the old code.
- The old worker does not subscribe to the new job types (`refreshGameIcon`,
  `refreshDueGameIcons`, `sweepGameIcons`), so jobs queued before the rollback are never
  delivered to it: they stay in the jobs stream until it expires them, and a later roll forward
  runs them (harmless: each re-checks its row under the lock). The cron entries live in the worker's
  memory only, so the old worker has no game icon cron at all.
- **The old asset deletion queue has no `game-icons/` check**: a game icon blob queued for deletion
  when you roll back (a retired picture, a blocked one, a discarded upload) is deleted unchecked,
  even if a row serves it again by then. After a rollback and a later roll forward such an icon
  can answer 404 until its row's next refresh (up to 30 days) stores it again. To avoid it, before
  rolling back set `feature_game_icons` to 0 for everyone (step 9) and wait until the asset
  deletion queue has run twice (it runs every 5 minutes) so no `game-icons/` deletion is still
  queued; or accept that a few icons may be missing for a while after a roll forward.
- Old clients ignore `icon`, and an old gateway drops `steam_app_id`.

Clients see another gateway reconnect, and activities lose their icons.

## Known gaps

- **The own lookup tells anyone whether an icon is stored:** any signed-in user can call
  `POST /game-icons/steam/lookup` with any app id, so they can learn whether the instance stores an
  icon for that game (roughly, whether someone here has played it). It never says who, and it is
  rate limited to 30 a minute per user.
- **A slow first fetch shows from the next activity change**, not at once: republishing running
  presences when the fetch ends is a follow-up (spec §12).
- **No admin panel page** for the icon table; the routes are there.
- **No separate "serve stored, fetch nothing new" switch** (`game_icons_upstream`, spec §6.5):
  the limit at 0 for everyone is the only off switch in v1.
- **Blocked icons in caches**, as in step 8.
