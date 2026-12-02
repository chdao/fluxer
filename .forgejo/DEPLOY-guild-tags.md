# Deploying community tags

For Charles to run himself. Nothing here has been run by an agent: no image pushed to the
cluster, no manifest changed in `~/projects/fluxer`, no `kubectl` command run, and no request
sent to `fluxer.forked.io`.

What ships: the server half of community tags (charles/fluxer-native#1530), branch
`feat-guild-tags` of `charles/fluxer`, cut from `main` at `27016e2bf`. A community may set a
**tag**: 1 to 4 letters or digits of any script (NFKC, case kept; no spaces, punctuation or
emoji), an optional **badge** (one of its own custom emoji, or a Unicode emoji) and an optional
non-expiring invite for its tag card. A member may **wear** one community's tag; it is shown after
their name everywhere their user object is shown (members, messages, DMs, friends, profiles,
voice, READY).

The worn tag is stored per user (`user_guild_tags`, the community id and the generation of its tag)
with a wearer index per community (`guild_tag_wearers`); the text and badge are read from the
community's row every time a user object is built, through two per-process caches (30 s). So an
edit of the tag changes what every wearer shows, with one `GUILD_TAG_UPDATE` to the community and
no event per wearer. A tag removed and set again is a new generation: its earlier wearers wear
nothing until they choose it again. A user whose profile is hidden or restricted shows no tag to
others; a community that is unavailable (enforcement, or deletion pending) shows its tag on no one
and its tag card answers 404. A failed tag read never fails a request: the user objects go out
without tags, and the API logs one warning a minute (`Could not resolve community tags`, no ids).

`nameplate_flags` bit 3 (8, `HIDE_OTHER_TAGS`) is a community setting **clients enforce**: the
server keeps `tag` on user objects everywhere (user objects are shared across communities, so it
cannot strip them per community reliably).

Docs: `fluxer_docs` page "Community tags" (`http-api/guild-tags`), and `tag` on "Users" (partial
user), "Guilds" (guild object, `HIDE_OTHER_TAGS`, masks), "Instance" (`features.guild_tags`,
`feature_guild_tags`), gateway events (`GUILD_TAG_UPDATE`, READY's `guild_tags`), "Admin users"
(clear field `guild_tag`, trait `no_guild_tag`) and "Admin guilds" (clear field `tag`). Wire
contract and shared fixtures for the client: `packages/constants/fixtures/guild_tags/`.

**Privacy:** wearing a tag shows everyone who can see the user that they are a member of that
community. Setting a tag makes the community's name, icon, tag and tag invite readable by every
logged-in user of the instance (`GET /guild-tags/{g}`). No log line names a user with a community
(the worker logs the job kind and counts only); the community's audit log records tag edits as
`GUILD_UPDATE`, and an admin clear's enforcement evidence records `<guild id>:<text>`.

## What changes, per image

| Image | Changes | Needed? |
| --- | --- | --- |
| api (also runs the worker) | admin route `POST /admin/guild-tags/reconciles` (`guild:update:settings`, audited `reconcile_guild_tags`; see 7); routes `PUT`/`DELETE /guilds/{g}/tag` (`MANAGE_GUILD`; 6 sets or removals per community per 10 minutes, plus the route bucket `guild:tag:update::guild_id` 10/min; audited as `GUILD_UPDATE` with keys `tag_text`, `tag_badge_emoji_id`, `tag_badge_emoji_name`, `tag_invite_code`), `PUT`/`GET /users/@me/guild-tag`, `GET /guild-tags/{g}`; `tag` on the guild object (always, null included) and on user objects (members, messages, reactions, DMs, relationships, profiles, the own user, READY's session data); the dispatches `GUILD_TAG_UPDATE` (to the community) and, on a wear, `USER_UPDATE` + a member update per community; `nameplate_flags_mask` accepts 8, 9, 12, 13; the limit key `feature_guild_tags`, the trait `no_guild_tag`; `features.guild_tags` in discovery and `guild_tags` in the session data's `enabled_gateway_features` (and `disabled_gateway_features` when off for everyone); admin clear fields `guild_tag` (users) and `tag` (guilds). Worker: the task `clearGuildTagWearers` (kinds `tag_gone`, a walk over a community's wearer index; `reconcile`, the same walk clearing wearers who are no longer members; `wearer_left`; `reconcile_all`, the operator's reconcile) and a pass in the existing per-minute cron `settlePersonalNameplates` over the new ledger `guild_tag:jobs` | yes |
| gateway | `tag` on users passes through every path that normalises users (`user_utils`: members, presences, READY's users, DM recipients, the session's own user; the user-update comparison sees a tag change); a presence, its cache and a community's member copy never carry `tag: null` (no key = none; the user-update bus between gateway processes keeps the null so communities see a tag taken off), a `USER_UPDATE` without the `tag` key keeps the tag the presence holds (the API leaves it out only when it could not read tags), and a user marked `profile_restricted` carries no tag; `GUILD_TAG_UPDATE` is a known event that passive sessions receive; READY lists `guild_tags` when the API opts in | yes |
| admin | "Community tag" among the user's clear fields and the guild's "Clear Guild Fields"; regenerated `openapi-admin.json` | yes, for the panel controls |
| media-proxy | nothing | no behaviour change |
| app-proxy-self-hosted | nothing | no behaviour change |

The upstream **users** and **messages** services (not built by the fork) are untouched: they know
nothing of tags, and the API adds `tag` to the partial users they answer. Nothing needs them
changed.

`scripts/pin-images.sh` pins every image in its `FORK_IMAGES` list (api, gateway, media-proxy,
app-proxy-self-hosted, admin) to the one tag you give it, so **all five images must exist under
that tag**: dispatch `build-images.yaml` with an empty `images` input (all five).

## 0. Images (done by the orchestrator, not by you)

The orchestrator dispatches `build-images.yaml` on `feat-guild-tags` (`workflow_dispatch`, empty
`images`) and records the tag and the digests here. The moving `:soundboard` tag is pushed only
from `refs/heads/main`, so a branch build leaves it alone.

| Image | Tag | Digest |
| --- | --- | --- |
| api | | |
| gateway | | |
| media-proxy | | |
| app-proxy-self-hosted | | |
| admin | | |

Below, `TAG` is that tag.

## 1. Merge (or deploy the branch tag)

Either merge `feat-guild-tags` into `main` on `charles/fluxer` (a push to `main` builds again and
moves `:soundboard`; deploy that new `main` tag then), or deploy the branch tag from step 0 as it
is.

## 2. Back up

```sh
cd ~/projects/fluxer
STAMP=$(date +%Y%m%d-%H%M)
cp -a k8s k8s.bak-$STAMP-pre-guild-tags
umask 077   # the dump holds every account: readable by you only
kubectl -n fluxer exec deploy/postgres -- pg_dump -U fluxer -Fc fluxer \
  > backups/fluxer-pg-$STAMP-pre-guild-tags.dump
```

Nothing in this release rewrites existing data; the dump is only for a rollback that misbehaves.
Nothing is written to the media bucket.

## 3. Pin and apply

```sh
cd ~/projects/fluxer
scripts/pin-images.sh "$TAG"
diff -ru k8s.bak-$STAMP-pre-guild-tags k8s   # only the fork image lines should change
kubectl apply -f k8s/50-core.yaml
for d in api worker gateway media-proxy app-proxy admin; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

- Do **not** use `scripts/apply.sh`: it runs `scripts/gen-secrets.sh`, which regenerates secrets.
  This release adds **no DDL, no secret, no config variable, no manifest change and no new
  outbound host**.
- Clients: the gateway restart closes every websocket; clients reconnect by themselves, and voice
  calls in progress drop and must be rejoined.

### Order, and every mixed-version pair

`kubectl apply` rolls every deployment at once, and every pair below is tolerated. If you roll by
hand, roll in this order: **worker, then api (all pods), then gateway, then admin**
(media-proxy and app-proxy any time). A new worker understands every job a new API queues; a new
gateway advertises `guild_tags` only once a new API opts in; the panel's new fields need the new
API.

**No tag edits (set, change, remove) and no leaving of test communities whose tag you wear until
the worker and api rollouts have both finished.** An old worker terminates the tag jobs a new API
queues, and an old API pod queues none (see the table). No client offers the feature before READY
lists `guild_tags`, which takes a new API behind a new gateway, so in practice this only concerns
your own tests. If you did anyway, run the reconcile of section 7 once everything has rolled.

| While these run together | What happens | Why it is fine |
| --- | --- | --- |
| new API, old worker | the old worker does not know the task `clearGuildTagWearers`: it terminates the job (`Unknown task type`). Walks (`tag_gone:<guild>`, and `reconcile:<guild>` recorded when a wearer leaves) stay on the ledger `guild_tag:jobs`, and a **new** worker's cron queues them again 15 minutes after they were recorded; the `reconcile` walk then clears the member who left, so a lost `wearer_left` is repaired too | the API resolves the tag from the community's row, so a removed tag is shown nowhere anyway; a member who left shows the tag for at most about 15 minutes after the new worker is up. Roll the worker first to avoid both. The old worker's cron never reads `guild_tag:jobs` |
| old API, new worker | the old API queues no tag jobs | nothing new is asked of old code |
| new API, **old gateway** | the old gateway **strips `tag` from every user object it normalises** (its `user_utils:partial_user_fields/0` is a fixed whitelist): member lists, member events, presences, READY's users, DM recipients, the session's own user. Message events, which it does not normalise, keep `tag`. READY has no `guild_tags` (its opt-in list is fixed). `GUILD_TAG_UPDATE` is an unknown name there (no atom): not checked whether it reaches active sessions; passive sessions in large communities do not get it | new clients do not show tags over a connection whose READY lacks `guild_tags`, and ignore the key |
| old API, new gateway | the session data has no opt-in, so READY does not list `guild_tags`; no user or guild carries `tag` | no client is told about a feature the API lacks |
| old and new API pods side by side | an old pod builds users without `tag` and guilds without `tag` (the gateway keeps the guild's last `tag`: a `GUILD_UPDATE` merges, and an absent key is kept; likewise a new gateway keeps a user's held `tag` through an old pod's `USER_UPDATE`, which has no key); an old pod answers 404 to the tag routes, refuses `nameplate_flags_mask` 8/9/12/13 with `INVALID_FORM_BODY` (and reads a mask-less PATCH as bit 0 only, as the new code does); a member leaving through an old pod queues no `wearer_left` and records no `reconcile` (nothing repairs it by itself: run the reconcile of section 7 after the roll); an old pod's full guild row writes keep the tag columns (the key-value backend merges a row's columns) | visible only while it rolls, and only to clients whose READY listed `guild_tags` |
| new admin panel, old API | the clear fields "Community tag" answer `INVALID_FORM_BODY` | harmless |

## 4. Database and Valkey

Production runs the **Postgres key-value backend** (`FLUXER_DATABASE_BACKEND=postgres`): **no
schema step and no DDL**. New logical tables, created by their first write: `user_guild_tags`
(one row per user wearing a tag, keyed by user id: the community id, when it was put on and the
tag's generation `tag_generation`) and `guild_tag_wearers` (one partition per community, one row
per wearer). New columns on the `guilds` rows: `tag_text`, `tag_badge_emoji_id`,
`tag_badge_emoji_name`, `tag_badge_animated`, `tag_invite_code`, `tag_generation` (when the tag was
set from none, in milliseconds; kept across edits); rows written before read as "no tag", and a
missing generation reads as 0 on both sides. Valkey: the sorted set `guild_tag:jobs` (entries
`tag_gone:<guild id>` and `reconcile:<guild id>`, never a user id) and the rate-limit keys
`guild_tag_edits:<guild id>`.

## 5. Check the feature

Only once every `rollout status` has reported `successfully rolled out`.

1. **Limits page** (admin panel): "Community Tags" (`feature_guild_tags`, category Features) is
   listed, on.
2. **Discovery:**

   ```sh
   curl -s https://fluxer.forked.io/.well-known/fluxer | python3 -c 'import json,sys;print(json.load(sys.stdin)["features"].get("guild_tags"))'
   ```

   prints `True`.
3. **READY:** a Flaxative build with the client half offers tags only when this connection's
   READY listed `guild_tags`.
4. **Set, wear, see:** with the client half, set a tag in a test community (Community settings >
   Tag), wear it (User settings > Profile > Community tag), and look from a second account in
   another community you share: the chip shows after the name in the member list and on a new
   message. Edit the tag text: the members of the test community see the new text at once (one
   `GUILD_TAG_UPDATE`). Remove the tag: the chip disappears; the worker log shows the walk:

   ```sh
   kubectl -n fluxer logs deploy/worker --since=5m | grep 'Cleared community tag wearers' | grep tag_gone
   ```

   and `kubectl -n fluxer exec deploy/valkey -- valkey-cli zrange guild_tag:jobs 0 -1` (use your
   Valkey deployment's name) lists nothing once it has run.
5. **Tag card:** `GET /guild-tags/<id>` from an account outside the community answers the name,
   icon and tag; a community without a tag answers 404 `UNKNOWN_GUILD`.
6. **Refusals:** setting the text `a b` or `😀` answers 400 `INVALID_FORM_BODY` on `text`; wearing
   the tag of a community you are not in answers 404 `UNKNOWN_GUILD`.
7. **Logs never pair a user with a community:** `kubectl -n fluxer logs deploy/worker --since=30m |
   grep 'community tag'` shows lines with `kind` and counts only.

## 6. Turning it off

- **For everyone:** set `feature_guild_tags` to **0 in every limit rule that mentions it**,
  including the stock `premium` rule if your instance has one. Then putting a tag on answers
  `MISSING_PERMISSIONS`, user objects the API builds from then on carry no `tag`, discovery says
  `features.guild_tags: false` and READY leaves `guild_tags` out of `gateway_features`. Choices and
  communities' tags stay stored; turning it back on shows them again.

  **No event is sent for a limit change, and the gateway keeps the member and presence copies it
  holds** (built when a community was loaded or a user connected): clients holding a member, and
  new connections' READY and member lists, keep the `tag` those copies carry until the member next
  changes or the gateway restarts. New clients also hide tags once READY no longer lists
  `guild_tags`, which is what matters to them. To drop the copies at once, restart the gateway
  (`kubectl -n fluxer rollout restart deployment gateway`; every websocket reconnects and voice
  calls drop).
- **For one user:** give them the trait `no_guild_tag` (they cannot put one on), and clear
  "Community tag" on their user page (takes it off now, with their member updates).
- **For one community:** clear "Community tag" in its "Clear Guild Fields" (removes the tag and
  walks its wearers), or its admins remove it themselves. A community can also hide other
  communities' tags inside it with `HIDE_OTHER_TAGS` (clients enforce it).

## 7. Rollback

Re-pin the previous tag (`scripts/pin-images.sh <old tag>`, or copy the step 2 backup's yaml back)
and `kubectl apply -f k8s/50-core.yaml`. Nothing is needed beforehand.

**What a rollback loses** (nothing stored is deleted; these are the repairs the old code does not
make while it runs):

- Members who leave a community while the old code runs keep its tag as their choice (old code
  queues no `wearer_left` and records no `reconcile`).
- Communities deleted while the old code runs: their wearers keep a choice naming a community that
  no longer exists (it shows nothing, since there is no row; the choice and index rows stay).
- The tag columns, `user_guild_tags`, `guild_tag_wearers` and the `guild_tag:jobs` ledger stay as
  they were; walks on the ledger wait for the roll forward.
- While rolled back: no `tag` on any payload, the tag routes answer 404, the admin clear fields
  `guild_tag` / `tag` and the reconcile route do not exist.

Then:

- **Old API:** user and guild objects lose `tag`; the tag routes answer 404; discovery and READY no
  longer offer the feature. The guild columns, `user_guild_tags` and `guild_tag_wearers` stay
  untouched (old code never reads or writes them), and bit 3 of `nameplate_flags` survives the old
  code's writes. A PATCH that sends `nameplate_flags` with bit 3 set (a client echoing back 8) is
  refused by the old code with `INVALID_FORM_BODY`; new clients stop offering it once READY no
  longer lists `guild_tags`.
- **Old worker:** a queued `clearGuildTagWearers` job is terminated (unknown task); the
  `guild_tag:jobs` ledger stays in Valkey, harmless, and is drained by the next roll forward.
- **Old gateway:** strips `tag` from users (see the table above).
- **Roll forward** shows every stored choice again, and the cron drains what waited on the ledger.
  **Then run the reconcile once** (as an admin with `guild:update:settings`, from the admin API;
  the admin panel has no button for it):

  ```sh
  # The API base is discovery's endpoints.api (derived as <scheme>://<host>/api; not checked
  # against your live instance by the agent that wrote this).
  API=$(curl -s https://fluxer.forked.io/.well-known/fluxer | python3 -c 'import json,sys;print(json.load(sys.stdin)["endpoints"]["api"])')
  read -rs ADMIN_KEY   # an Admin API key with guild:update:settings; not echoed, not in history
  curl -s -X POST "$API/v1/admin/guild-tags/reconciles" \
    -H "Authorization: Admin $ADMIN_KEY" -H 'X-Audit-Log-Reason: reconcile after rollback'
  unset ADMIN_KEY
  ```

  It answers `{"success": true}` at once; a background job walks every stored choice and, for each
  community named, clears every wearer who is no longer a member (all of them when the community has
  no tag or no longer exists). Check it ran: `kubectl -n fluxer logs deploy/worker --since=10m |
  grep 'Cleared community tag wearers' | grep reconcile`, and the ledger
  (`valkey-cli zrange guild_tag:jobs 0 -1`) empties within a few minutes. Safe to run again; also
  the fix for any member who still shows the tag of a community they left.

Restore the step 2 dump only if the old code misbehaves on rows the new code wrote (not expected).

## Notes

- **Cost per user object:** two map lookups in the process caches; a miss is one batched key read
  per table (`IN (...)` of up to 100 ids). READY and member-list loads resolve their whole batch at
  once.
- **Staleness:** another API process may serve the previous tag for up to 30 s after a change.
  Clients that are members of the tag's community render from the guild object (always current).
  Viewers outside it see an edit through the edit walk (see "Edits reach those outside the
  community" below) and a removal through the removal walk: each wearer's own updates.
- **Bounds:** an edit sends one event to the community, and when it changes what wearers show (text
  or badge) one edit walk, about 35 s later; a removal walks the community's wearer index. Both
  walks go 100 wearers at a time and send each wearer's own updates (`USER_UPDATE` and one member
  update per community they are in, as an avatar change), at most 6 sets or removals per community
  per 10 minutes. Nothing walks the instance's users.
- **Account deletion** needs nothing new: the deletion removes each membership through
  `GuildRepository.deleteMember`, which queues the `wearer_left` job for a worn tag.

## Edits reach those outside the community (branch `feat-guild-tag-broadcast`)

A follow-up release, cut from `main` at `76f585427`. Before it, an **edit** of a tag (text or
badge) reached only the community's members (`GUILD_TAG_UPDATE`); people outside it who see a
wearer (another shared community, a DM, a friend) kept the old text until they next received that
wearer's user object. Removals already reached them (the removal walk sends each wearer's updates).

**What it does:** an edit that changes the text or the badge (a `PUT /guilds/{g}/tag`, or a badge
dropped because its emoji was deleted; not an invite change, not a tag set from none) records
`tag_edit:<guild id>` on the ledger `guild_tag:jobs` and queues a `clearGuildTagWearers` job of the
new kind `tag_edit`, to run 35 s later (`GUILD_TAG_EDIT_WALK_DELAY_MS`: past the 30 s tag caches of
every API process, so its user objects are the last word). The job walks the community's wearer
index, 100 at a time, and for each wearer who still wears the current tag and whose profile others
may see, sends exactly what a change of their own sends: `USER_UPDATE` (the gateway publishes it on
the presence bus: a `PRESENCE_UPDATE` to friends, DM partners and communities when the wearer is
online and not invisible, and each community's member copy) and a `GUILD_MEMBER_UPDATE` in each of
their communities (which also refreshes the member copies of offline and invisible wearers). It
clears nothing. A job whose `ledgerAt` is no longer the entry's score was overtaken by a later edit
and walks nobody, so edits within 35 s are walked once. A lost job is queued again by the cron 15
minutes after it was recorded, as the other walks are.

**Privacy:** every event goes where that wearer's own profile change would go; nobody learns
anything about a community or a wearer they could not already see. No log line names a user or a
community (`Cleared community tag wearers` with `kind: tag_edit`, `pages`, `cleared: 0`, `told`).

**Images:** api (with the worker) only. No gateway change (its tests gained one case pinning the
behaviour the walk relies on), no DDL, no secret, no config variable, no manifest change. New Valkey
ledger entries `tag_edit:<guild id>` in the existing `guild_tag:jobs`.

**Order: worker, then api.** Mixed versions:

| While these run together | What happens | Why it is fine |
| --- | --- | --- |
| new API, old worker | the old worker cannot parse the kind `tag_edit`: the job fails and is retried, then dead-lettered (error log lines); the old worker's cron drops the `tag_edit:` ledger entry as malformed (`Dropped a malformed community tag ledger entry`, a warning) | outsiders keep the old text until they next receive the wearer's user object, as before this release. Roll the worker first |
| old API, new worker | the old API queues no edit walks | as before |
| old and new API pods | an edit through an old pod queues no walk | as before, for that edit |

**Check:** with two accounts in a shared community other than the tag's, edit the tag text; about
35 s later the second account's member list shows the new text without a reconnect, and
`kubectl -n fluxer logs deploy/worker --since=5m | grep 'Cleared community tag wearers' | grep
tag_edit` shows the walk (`told` = the wearers told).

**Rollback:** re-pin the previous api image. Queued `tag_edit` jobs then fail in the old worker
(retried, dead-lettered) and its cron drops the `tag_edit:` ledger entries; nothing stored changes.
Edits made while rolled back reach outsiders lazily again.
