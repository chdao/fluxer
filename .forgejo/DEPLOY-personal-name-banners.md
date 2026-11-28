# Deploying personal name banners

For Charles to run himself. Nothing here has been run by an agent: no image pushed to the
cluster, no manifest changed in `~/projects/fluxer`, no `kubectl` command run, and no request
sent to `fluxer.forked.io`.

What ships: the server half of personal name banners (charles/fluxer-native#1516, spec
`docs/superpowers/specs/2026-11-28-fluxer-native-personal-name-banners-design.md` and plan
`docs/superpowers/plans/2026-11-28-personal-name-banners-server.md` in charles/fluxer-native),
branch `feat-personal-nameplates` of `charles/fluxer`, cut from `main` at `b9d1907e4`. Each user
may upload `max_personal_nameplates` (1 by default) member-list name banners of their own and wear
one per community, or in all of them at once. Each community decides with `nameplate_flags` bit 0
whether its member list shows them; where it does not, the member's row shows their community or
instance banner choice there (the fallback). The server enforces all of it, so today's Flaxative
and the web app keep working, and an old Flaxative draws a personal banner exactly as the
community allows.

Docs: `fluxer_docs` pages "Member cosmetics" (section "Personal name banners" and the four new
routes), "Guilds" (`nameplate_flags`), "Instance" (`features.personal_nameplates`,
`max_personal_nameplates`), "Guild members" (`personal: true`), the gateway events page (READY's
`personal_nameplates`) and "Admin users" (the clear field, the trait, turning it off).

## What changes, per image

From `git diff origin/main...feat-personal-nameplates --stat`:

| Image | Changes | Needed? |
| --- | --- | --- |
| api (also runs the worker) | tables `user_nameplates` and `guild_personal_nameplate_wearers`, the columns `guild_nameplates_by_id.owner_id/slot`, `guild_members.personal_nameplate_id`, `guilds.nameplate_flags`; the routes `GET/POST /users/@me/nameplates`, `PUT/DELETE /users/@me/nameplates/{slot}`, `GET /guilds/{g}/members/@me/cosmetics`; `personal_nameplate_id` on the two wear routes, `personal_nameplate` on the moderator reset, `nameplate_flags` on `PATCH /guilds/{g}` (4 changes per 10 minutes per community); member payloads with the personal banner (`personal: true`) or the fallback; the limit key `max_personal_nameplates`, the trait `no_personal_nameplates`, the error `MAX_PERSONAL_NAMEPLATES`; `features.personal_nameplates` in discovery and `enabled_gateway_features` in the session data; the admin clear field `personal_nameplate` and `personal_nameplates` in the admin user response; account deletion removes the user's banners. Worker: the clearing-job kinds `personal_replaced`, `personal_deleted`, `personal_display_changed`, and the per-minute cron `settlePersonalNameplates` (at second 20), the only code that deletes a personal picture | yes |
| gateway | READY lists `personal_nameplates` in `gateway_features` only when the API's session data opts in (`enabled_gateway_features`) and does not disable it; `nameplate_flags` kept as an integer guild field through READY and `GUILD_UPDATE` | yes |
| admin | the user page shows the user's personal banners (a preview) and offers "Personal name banner" among the fields to clear; regenerated `openapi-admin.json` | yes, for the panel controls |
| media-proxy | one contract test that a personal banner's URL is an ordinary `nameplates/{id}/{hash}.webp` path | no behaviour change |
| app-proxy-self-hosted | nothing in `fluxer_app` | no behaviour change |

`scripts/pin-images.sh` pins every image in its `FORK_IMAGES` list (api, gateway, media-proxy,
app-proxy-self-hosted, admin) to the one tag you give it, so **all five images must exist under
that tag**: `build-images.yaml` is dispatched with an empty `images` input (all five). Deploying the
media-proxy and app-proxy images of this tag is harmless.

## 0. Images (done by the orchestrator, not by you)

The orchestrator dispatches `build-images.yaml` on `feat-personal-nameplates` (`workflow_dispatch`,
empty `images`) and records the tag `2026.1120.185209-sb.<sha9>` and the digests here. The moving
`:soundboard` tag is pushed only from `refs/heads/main`, so a branch build leaves it alone.

| Image | Tag | Digest |
| --- | --- | --- |
| api | | |
| gateway | | |
| media-proxy | | |
| app-proxy-self-hosted | | |
| admin | | |

Below, `TAG` is that tag.

## 1. Merge (or deploy the branch tag)

Either merge the PR `feat-personal-nameplates` into `main` on `charles/fluxer` (a push to `main`
builds again and moves `:soundboard`; deploy that new `main` tag then), or deploy the branch tag
from step 0 as it is. The images are the same code either way.

## 2. Back up

```sh
cd ~/projects/fluxer
STAMP=$(date +%Y%m%d-%H%M)
cp -a k8s k8s.bak-$STAMP-pre-personal-banners
umask 077   # the dump holds every account: readable by you only
kubectl -n fluxer exec deploy/postgres -- pg_dump -U fluxer -Fc fluxer \
  > backups/fluxer-pg-$STAMP-pre-personal-banners.dump
```

Nothing in this release rewrites existing data; the dump is only for a rollback that misbehaves.
No SeaweedFS copy is needed: new objects are only added under `nameplates/`.

## 3. Pin and apply

```sh
cd ~/projects/fluxer
grep -n 'FORK_IMAGES=' scripts/pin-images.sh   # api gateway media-proxy app-proxy-self-hosted admin
scripts/pin-images.sh "$TAG"
diff -ru k8s.bak-$STAMP-pre-personal-banners k8s   # only the fork image lines should change
kubectl apply -f k8s/50-core.yaml
for d in api worker gateway media-proxy app-proxy admin; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

- Do **not** use `scripts/apply.sh`: it runs `scripts/gen-secrets.sh`, which regenerates secrets.
  This release adds **no DDL, no secret, no config variable, no manifest change and no new
  outbound host**.
- `scripts/upgrade.sh` is not needed: every changed deployment gets a new tag, so the apply rolls
  it. Run it only if a deployment did not roll (it restarts the gateway a second time).
- If upstream `image:` lines change in the diff, upstream's `v1` has moved since the last sync;
  handle it as in `DEPLOY-member-cosmetics.md` step 3.
- Clients: the gateway restart closes every websocket; clients reconnect by themselves, and voice
  calls in progress drop and must be rejoined.

### Order, and every mixed-version pair

`kubectl apply` rolls every deployment at once, and that is safe: every pair below is tolerated,
and nothing is lost. If you roll by hand, the narrowest order is **worker, then api, then
gateway, then admin** (media-proxy and app-proxy any time): a new worker understands everything an
old API queues, and a new gateway advertises the feature only once a new API opts in.

API and worker share the `api` image but are separate deployments; the gateway rolls separately.

| While these run together | What happens | Why it is fine |
| --- | --- | --- |
| new API, old worker | account deletions it processes leave the user's personal banners stored (see step 8); the jobs `personal_replaced`, `personal_deleted` and `personal_display_changed` fail the old worker's payload check on every delivery and end in the dead-letter queue; a "use everywhere" job drops the personal banner (a request that set only a personal banner writes nothing); a community `blocked` job leaves the personal column and removes its index row | every personal job is on the ledger (`personal_nameplate:jobs`) until a worker finishes it; the new worker's cron queues each one again once it is 15 minutes overdue, so lost jobs run after the roll. Member payloads check the blocklist themselves, so a blocked personal banner is not shown anyway. A lost "everywhere" is visible to the user (their banner is not applied) and pressing again works |
| old API, new worker | the old API queues only the old job kinds; the new worker handles them, and its cron finds nothing to do | nothing new is asked of old code |
| new API, old gateway | READY has no `personal_nameplates` (the old gateway lists a fixed set); the member key `personal` and the guild key `nameplate_flags` pass through | new clients do not use the feature over that connection |
| old API, new gateway | the session data has no `enabled_gateway_features`, so READY does not list `personal_nameplates` | no client is told about routes the API lacks |
| old and new API pods side by side | an old pod builds member payloads without the personal banner (viewers see the fallback until a new pod sends that member again); an old pod's guild PATCH ignores `nameplate_flags`; an old pod's moderator reset `{nameplate: true}` clears only the community slot; the personal routes answer 404 on an old pod | visible only while it rolls; the personal column and `nameplate_flags` survive old writes (the key-value backend merges a row's columns) |
| new admin panel, old API | the clear field "Personal name banner" answers `INVALID_FORM_BODY`; the user page shows no banners | harmless |

## 4. Database and Valkey

Production runs the **Postgres key-value backend** (`FLUXER_DATABASE_BACKEND=postgres`): **no
schema step and no DDL**. The first writes create rows under the new logical tables
`user_nameplates` (partition `user_id`) and `guild_personal_nameplate_wearers` (partition
`guild_id`), and the new columns on existing rows. A personal banner's `guild_nameplates_by_id`
row has `guild_id = 1` (`PERSONAL_SCOPE`) and `owner_id` set; it is in no `guild_nameplates`
partition. Valkey gets the sorted sets `personal_nameplate:settle`, `personal_nameplate:retired`
and `personal_nameplate:jobs` (no user id in any key or member) and the short lock
`cosmetics:personal:<user id>` (10 s). The media bucket gets objects `nameplates/<id>/<digest>`,
as community banners do.

## 5. Check the feature

Only once every `rollout status` has reported `successfully rolled out`.

1. **Limits page** (admin panel): "Personal Name Banners" (`max_personal_nameplates`, category
   Expressions) is listed, at 1.
2. **Discovery:**

   ```sh
   curl -s https://fluxer.forked.io/.well-known/fluxer | python3 -c 'import json,sys;print(json.load(sys.stdin)["features"].get("personal_nameplates"))'
   ```

   prints `True`.
3. **READY:** a Flaxative build with the client half shows the "Your banner" card in the banner
   picker; it does so only when this connection's READY listed `personal_nameplates`.
4. **The cron runs:** `kubectl -n fluxer logs deploy/worker --since=5m | grep 'Settled personal name banners'`
   shows one line a minute (at second 20) with `settled`, `retiredDeleted`, `retiredKept` and
   `requeued`, all 0 on a quiet instance.
5. **Upload, wear, hide:** with the client half, upload a banner on one account, wear it in a test
   community and look from a second account: the member list shows it. Turn "Show members' own
   banners" off in that community's settings: within seconds the row shows the community or
   instance banner chosen there (or none); turn it back on and the personal banner returns.
6. **Replace and delete clean up:** replace the picture, then delete the banner. Within 3 to 4
   minutes the worker log line shows `retiredDeleted` above 0, and the old URL answers 404:

   ```sh
   # MEDIA: endpoints.media of /.well-known/fluxer; ID and HASH from the client's banner (asset without a_)
   curl -sI "$MEDIA/nameplates/$ID/$HASH.webp" | head -1
   ```

   `kubectl -n fluxer exec deploy/valkey -- valkey-cli zcard personal_nameplate:jobs` (use your
   Valkey deployment's name) is 0 once the jobs have finished.
7. **Logs never pair a user with a banner:** `kubectl -n fluxer logs deploy/api --since=30m | grep -i 'personal'`
   shows no line with both a user id and a nameplate id or hash.
8. Your checklist from the client plan's acceptance document.

## 6. Turning it off

- **For everyone:** set `max_personal_nameplates` to **0 in every limit rule that mentions it**,
  including the stock `premium` rule (filter: the `premium` trait) if your instance has one. Rules
  with filters only ever **raise** a value, so a 0 in the `default` rule alone is undone for anyone
  another rule matches. Then:
  - discovery says `features.personal_nameplates: false` and READY leaves `personal_nameplates` out
    of `gateway_features` (clients hide the feature at their next connection);
  - uploads and replaces answer `MISSING_PERMISSIONS`, and new member payloads show the fallback
    at once. No update is sent: clients that already hold a member keep drawing their banner until
    they get that member again;
  - users can still list and delete their banners; pictures stay stored until deleted.
  `feature_member_cosmetics` at 0 for everyone turns this off too, with all member cosmetics.
- **For one user:** give them the trait `no_personal_nameplates` (Admin API `PUT
  /admin/users/{id}/traits`, needs `user:update:traits`): their uploads, replaces and personal
  saves answer `MISSING_PERMISSIONS`. The trait does not hide what they wear already: also clear the
  field "Personal name banner" on their user page (`user:update:profile`, under an enforcement
  basis if wanted), which deletes every banner they have and takes it off everywhere. A limit rule
  with their trait at 0 does **not** work (it cannot lower the value).
- **For one community:** its admins turn "Show members' own banners" off, or block one banner by
  its id; moderators can reset a member's banner.

## 7. What "removed" means

Banner pictures have content-hashed URLs (`nameplates/{id}/{digest}.webp`) served with
`Cache-Control: public, max-age=31536000`. After a replace, a delete or an admin removal:

- **New payloads** stop naming the old picture at once on the API process that handled it, and
  within about 10 s on the others (their resolve cache).
- **Clients holding the member** get a `GUILD_MEMBER_UPDATE` from the job, usually within seconds,
  in every community where it was shown (after a replace, once more 15 to 75 s later, from the per-minute cron); an up-to-date
  Flaxative then stops drawing it.
- **The stored object** is deleted by the per-minute cron, at least 2 minutes after it stopped
  being current (after a delete, once its wearers are cleared), and only if no row names it again
  then. After that the media proxy answers 404, apart from its own in-memory cache, which holds an
  entry at most `FLUXER_MEDIA_PROXY_TRANSFORM_CACHE_TTL_MS` (2 minutes by default). A CDN purge is
  queued only when the instance has a purge adapter configured.
- **Anyone who already fetched it** keeps the bytes: browsers, client disk caches and any HTTP
  cache in between, for up to a year by the header.

So "removed" means no longer shown in up-to-date member lists and no longer fetchable from the
instance after a short grace; not unseen, and not recalled.

**Check at deploy what sits in front of the media host** (the spec leaves it to you): if the edge
Caddy or anything else caches `nameplates/…` responses, a deleted picture stays fetchable there
until that cache expires. Fetch one banner URL twice and look for `age`, `x-cache` or
`cf-cache-status` in the second answer's headers:

```sh
curl -sI "$MEDIA/nameplates/$ID/$HASH.webp" >/dev/null; curl -sI "$MEDIA/nameplates/$ID/$HASH.webp" | grep -iE '^(age|x-cache|cf-cache-status|via)'
```

Nothing printed means no shared cache answered.

## 8. Rollback

Re-pin the previous tag (`scripts/pin-images.sh <old tag>`, or copy the step 2 backup's yaml back)
and `kubectl apply -f k8s/50-core.yaml`. Nothing is needed beforehand. What really happens then:

- **Old API:** member payloads lose every personal banner (the old code does not read
  `personal_nameplate_id`) and show the fallback; the personal routes answer 404; guild objects
  lose `nameplate_flags`; discovery and READY no longer offer the feature. Personal banner rows
  cannot be worn by anyone on the old code: their `guild_id` is 1, and the old wear check asks for
  membership of guild 1, which nobody has. The personal column, `nameplate_flags` and the new
  tables survive the old code's writes (the key-value backend merges a row's columns, and the old
  code's diffs only touch the columns it knows).
- **Old worker:** personal jobs still queued fail its payload check and end in the dead-letter
  queue. Their ledger entries stay in Valkey. The cron does not exist on the old worker, so
  **no personal picture is deleted while rolled back**: retired pictures stay stored (a little
  bucket space), and nothing is deleted unchecked, because personal pictures never go through the
  asset deletion queue.
- **Roll forward** resumes everything: the cron drains the settle and retired sets (each picture
  still checked against the rows first) and queues every overdue ledger entry again, so deletes,
  replaces and community switches made before the rollback finish then. Choices come back as they
  were.
- **What does not catch up:** an account deletion processed by an old worker (while rolled back,
  or during the roll) keeps that account's personal banner rows and pictures: only the new code
  removes them. Nobody wears them, since the account's memberships are gone, but the pictures stay
  in the bucket. Wearer index rows of memberships that ended under the old code stay until the next
  walk that meets them removes them.
- Clients see another gateway reconnect; Flaxative hides the feature again (READY no longer lists
  it).

Restore the step 2 dump only if the old code misbehaves on rows the new code wrote (not expected).

## Known gaps

- **The report snapshot** (spec 6.3: the reported user's personal banner in the admin's report
  view) is not in this release; it needs a new asset field in the report snapshot and view, and is
  a follow-up.
- **A limit drop sends no update:** when a user's `max_personal_nameplates` drops below a banner's
  slot, new payloads stop showing it at once, but clients holding the member keep drawing it until
  they get the member again. A real takedown is the admin removal.
- **Removed is not recalled**, as in step 7.
