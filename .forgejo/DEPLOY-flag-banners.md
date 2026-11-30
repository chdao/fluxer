# Deploying flag banners

For Charles to run himself. Nothing here has been run by an agent: no image pushed to the
cluster, no manifest changed in `~/projects/fluxer`, no `kubectl` command run, and no request
sent to `fluxer.forked.io`.

What ships: the server half of flag banners (charles/fluxer-native#1528), branch
`feat-flag-banners` of `charles/fluxer`, cut from `main` at `4589dee9a`. A member may wear a
country or region flag beside their name in a community's member list. It is **not a picture**:
the server stores and sends only a code (`CA`, `CA-QC`, ...), and clients draw and animate the
flag themselves. The codes are the 249 officially assigned ISO 3166-1 alpha-2 codes, `EU`, `UN`,
and the subdivisions `CA-QC` (Quebec) and `US-MD` (Maryland) (`FLAG_BANNER_CODES` and
`FLAG_BANNER_SUBDIVISION_CODES` in `packages/constants/src/CosmeticsConstants.ts`). Clients draw
only the codes they have art for, so adding a code later is a server list change plus client art.

A flag never changes which name banner is reported: a client that does not know flags behaves
exactly as today. Each community decides with `nameplate_flags` bit 2 (`HIDE_FLAGS`, value 4)
whether its member list shows flags. A `PATCH /guilds/{g}` sets bit 2 only when it says so with
`nameplate_flags_mask` (4 or 5); without a mask only bit 0 is taken, as before, so a released
Flaxative that sends `nameplate_flags: 0` or `1` never clears a community's `HIDE_FLAGS`.

Docs: `fluxer_docs` pages "Member cosmetics" (section "Flag banners", and `flag` on the update
object, the reset and "Get my guild cosmetics"), "Guild members" (`cosmetics.flag`), "Guilds"
(`HIDE_FLAGS`), "Instance" (`features.flag_banners`, `feature_flag_banners`), the gateway events
page (READY's `flag_banners`) and "Admin users" (the clear field `flag_banner`, the trait, turning
it off). Shared fixtures for the client: `packages/constants/fixtures/flag_banners/`.

## What changes, per image

| Image | Changes | Needed? |
| --- | --- | --- |
| api (also runs the worker) | the column `guild_members.flag_banner` (text); `flag` on `PUT /guilds/{g}/members/@me/cosmetics` and `PUT /users/@me/cosmetics/everywhere` (same per-user limits as the other fields), `flag: true` on `DELETE /guilds/{g}/members/{u}/cosmetics`, `flag` and `flag_displayed` on `GET /guilds/{g}/members/@me/cosmetics`; `cosmetics.flag` in member payloads; `nameplate_flags` bit 2 settable on `PATCH /guilds/{g}` through the new `nameplate_flags_mask` (1, 4 or 5; absent means 1, the old behaviour; same 4 flips per 10 minutes, one per PATCH whatever bits change); the limit key `feature_flag_banners`, the trait `no_flag_banners`; `features.flag_banners` in discovery, `flag_banners` in the session data's `enabled_gateway_features` (and in `disabled_gateway_features` when off for everyone); the admin clear field `flag_banner`. Worker: the clearing-job kind `flag_display_changed` (a walk over the community's member rows that re-sends each flag wearer) and its ledger entry `flag_display:<guild id>` in `personal_nameplate:jobs`, which the existing per-minute cron re-queues when overdue | yes |
| gateway | READY lists `flag_banners` in `gateway_features` only when the API's session data opts in and does not disable it (the gateway keeps a fixed list of opt-in names, so a new name needs the new gateway). `cosmetics.flag` and `nameplate_flags` pass through unchanged | yes |
| admin | "Flag banner" among the profile fields to clear (always offered); regenerated `openapi-admin.json` | yes, for the panel control |
| media-proxy | nothing | no behaviour change |
| app-proxy-self-hosted | nothing | no behaviour change |

`scripts/pin-images.sh` pins every image in its `FORK_IMAGES` list (api, gateway, media-proxy,
app-proxy-self-hosted, admin) to the one tag you give it, so **all five images must exist under
that tag**: dispatch `build-images.yaml` with an empty `images` input (all five).

## 0. Images (done by the orchestrator, not by you)

The orchestrator dispatches `build-images.yaml` on `feat-flag-banners` (`workflow_dispatch`, empty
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

Either merge `feat-flag-banners` into `main` on `charles/fluxer` (a push to `main` builds again and
moves `:soundboard`; deploy that new `main` tag then), or deploy the branch tag from step 0 as it
is.

## 2. Back up

```sh
cd ~/projects/fluxer
STAMP=$(date +%Y%m%d-%H%M)
cp -a k8s k8s.bak-$STAMP-pre-flag-banners
umask 077   # the dump holds every account: readable by you only
kubectl -n fluxer exec deploy/postgres -- pg_dump -U fluxer -Fc fluxer \
  > backups/fluxer-pg-$STAMP-pre-flag-banners.dump
```

Nothing in this release rewrites existing data; the dump is only for a rollback that misbehaves.
Nothing is written to the media bucket.

## 3. Pin and apply

```sh
cd ~/projects/fluxer
scripts/pin-images.sh "$TAG"
diff -ru k8s.bak-$STAMP-pre-flag-banners k8s   # only the fork image lines should change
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
(media-proxy and app-proxy any time). A new worker understands everything an old API queues; a
new gateway advertises `flag_banners` only once a new API opts in; the panel's new field needs the
new API.

**Avoid `HIDE_FLAGS` flips and moderator resets until the api rollout has finished** (every api
pod on the new tag). An old api pod strips the fields it does not know: it reads a moderator reset
`{flag: true}` as an empty body and resets the member's banners and font as well, and it reads a
"show flags again" PATCH (`nameplate_flags: 0`, `nameplate_flags_mask: 4`) as a legacy bit 0 write
and shows personal banners instead. Both are visible only while old and new pods serve together.

| While these run together | What happens | Why it is fine |
| --- | --- | --- |
| new API, old worker | a `flag_display_changed` job (a community flipped `HIDE_FLAGS`) fails the old worker's payload check and ends in the dead-letter queue; its ledger entry `flag_display:<g>` stays. A "use everywhere" job carrying the flag mark (`flag: true`) loses it on the old worker: the other fields of the request are applied, the flag is not (a flag-only request writes nothing) | the new worker's cron queues the walk again once the entry is 15 minutes overdue. Payloads built meanwhile already obey the bit; only clients that already held a wearer miss the update until the walk runs. If an **old** worker's cron is still running 15 minutes after a flip, it drops the entry as malformed (it does not know `flag_display:`) and the walk is lost: members then update on their next change. A lost "everywhere" is visible (pressing again works) |
| old API, new worker | the old API queues no new job kinds | nothing new is asked of old code |
| new API, old gateway | READY has no `flag_banners` (the old gateway lists a fixed set); `cosmetics.flag` and `nameplate_flags` pass through | new clients do not offer flags over that connection |
| old API, new gateway | the session data has no opt-in, so READY does not list `flag_banners` | no client is told about a field the API lacks |
| old and new API pods side by side | an old pod builds member payloads without `flag`; an old pod's save **ignores** `flag` (its schema strips the unknown key: 200, nothing written); an old pod's PATCH refuses `nameplate_flags` 4 or 5 with `INVALID_FORM_BODY`, and **ignores `nameplate_flags_mask`**, so a new client's "show flags again" (`nameplate_flags: 0`, mask 4) on an old pod is read as "show personal banners" and clears bit 0; an old pod's moderator reset sees `{flag: true}` as an **empty body and resets everything** (banners and font); an old pod's admin clear refuses `flag_banner` | visible only while it rolls, and only to clients whose current READY listed `flag_banners` (which takes a new API pod behind a new gateway). The column and bit 2 survive old writes (the key-value backend merges a row's columns). Avoid moderator resets during the roll |
| new admin panel, old API | the clear field "Flag banner" answers `INVALID_FORM_BODY` | harmless |

## 4. Database and Valkey

Production runs the **Postgres key-value backend** (`FLUXER_DATABASE_BACKEND=postgres`): **no
schema step and no DDL**. The first flag save adds the column `flag_banner` to that member's row;
rows written before read as no flag. No new table, no blob, no index: flag banners have no wearer
index, so the `HIDE_FLAGS` walk pages the community's `guild_members` partition (100 rows a page)
and re-sends only the members with a flag. The ledger entry `flag_display:<guild id>` goes into the
existing sorted set `personal_nameplate:jobs` (no user id in it).

## 5. Check the feature

Only once every `rollout status` has reported `successfully rolled out`.

1. **Limits page** (admin panel): "Flag Banners" (`feature_flag_banners`, category Features) is
   listed, on.
2. **Discovery:**

   ```sh
   curl -s https://fluxer.forked.io/.well-known/fluxer | python3 -c 'import json,sys;print(json.load(sys.stdin)["features"].get("flag_banners"))'
   ```

   prints `True`.
3. **READY:** a Flaxative build with the client half offers flags; it does so only when this
   connection's READY listed `flag_banners`.
4. **Wear, hide, show:** with the client half, put on `CA-QC` in a test community and look from a
   second account: the row shows the flag, and the banner is the same as before. Turn "Show flags"
   off in that community's settings (bit 2): within seconds the flag is gone and the banner
   unchanged; turn it back on and the flag returns. The worker log shows the walk:

   ```sh
   kubectl -n fluxer logs deploy/worker --since=5m | grep 'Cleared member cosmetics' | grep flag_display_changed
   ```

   and `kubectl -n fluxer exec deploy/valkey -- valkey-cli zrange personal_nameplate:jobs 0 -1`
   (use your Valkey deployment's name) lists no `flag_display:` entry once it has run.
5. **Refusals:** a save with `flag: "ca"` or `"CA-XX"` answers 400 `INVALID_FORM_BODY` on `flag`.
6. **Logs never pair a user with a flag:** `kubectl -n fluxer logs deploy/api --since=30m | grep -E '"CA-QC"|flag_banner'`
   shows no line with a user id.

## 6. Turning it off

- **For everyone:** set `feature_flag_banners` to **0 in every limit rule that mentions it**,
  including the stock `premium` rule if your instance has one (rules with filters only ever
  raise a value). Then saves with a flag answer `MISSING_PERMISSIONS`, member payloads the API
  builds from then on carry no flag, discovery says `features.flag_banners: false` and READY leaves
  `flag_banners` out of `gateway_features`. Choices stay stored; turning it back on shows them
  again. `feature_member_cosmetics` at 0 turns flags off too.

  **No member update is sent for a limit change, and the gateway keeps the members it holds.** Each
  guild process keeps its members in memory, built when the guild was loaded and updated only by
  member events (`guild_data_index:normalize_map/1` builds `<<"members">>`; `guild_data_index_members:put_member/2`
  updates it on a member update). READY takes each guild's members from that state
  (`session_ready_collect.erl`, `maps:get(<<"members">>, GuildState)`) and the lazy member list reads
  the same map (`guild_member_list_read_cursor.erl`, `guild_data_index_members:member_map/1`); member
  chunks are inferred to be served the same way. So clients holding a member, and **new connections
  too** (their READY, member chunks and lazy lists), keep getting that member's flag until the member
  next changes or the gateway restarts. To apply it at once, restart the gateway
  (`kubectl -n fluxer rollout restart deployment gateway`; every websocket reconnects and voice calls
  drop). The same holds for the trait without the admin clear (which does send updates).
- **For one user:** give them the trait `no_flag_banners`: their saves with a flag answer
  `MISSING_PERMISSIONS`. The trait does not hide a flag already worn: also clear "Flag banner" on
  their user page (`user:update:profile`), which takes it off in every community at once (one member
  update per community, so the gateway's copies follow).
- **For one community:** its admins set `HIDE_FLAGS`; moderators can reset one member's flag
  (`flag: true`).

## 7. Rollback

Re-pin the previous tag (`scripts/pin-images.sh <old tag>`, or copy the step 2 backup's yaml back)
and `kubectl apply -f k8s/50-core.yaml`. Nothing is needed beforehand. Then:

- **Old API:** member payloads lose every flag; `flag` in saves is ignored; discovery and READY no
  longer offer the feature. The column `flag_banner` and bit 2 of `nameplate_flags` survive the
  old code's writes. A PATCH that sends `nameplate_flags` with bit 2 set (a client echoing back 4 or
  5) is refused by the old code with `INVALID_FORM_BODY`; sending 0 or 1 works and keeps bit 2.
  The moderator reset `{flag: true}` from a new client would reset everything on old code, but
  new clients stop sending it once READY no longer lists `flag_banners`.
- **Old worker:** a queued `flag_display_changed` job ends in the dead-letter queue, and the old
  cron drops its ledger entry once overdue: harmless, since payloads no longer carry flags at all.
- **Roll forward** shows every stored choice again; communities keep their bit 2.

Restore the step 2 dump only if the old code misbehaves on rows the new code wrote (not expected).

## Notes

- **Account deletion** needs nothing new: the flag is a column of the member row, and the
  deletion removes each membership (`UserDeletionService` calls `GuildRepository.deleteMember`,
  which deletes the `guild_members` row).
- **Logs:** no log line names a flag code with a user. The "use everywhere" job payload (logged by
  the worker service when a job cannot be queued) carries only `flag: true`; the code stays in the
  request's Valkey record `cosmetics:everywhere:<user id>` (24 h), like the other "everywhere"
  ordering data. Guild audit entries (`MEMBER_UPDATE` with key `flag`) and enforcement evidence
  (the codes worn) do record the code, as they record banner ids.
- **The walk reads every member row** of a community on each `HIDE_FLAGS` flip (bounded by the 4
  flips per 10 minutes) and has **no time bound**: in a very large community the updates take a
  while to all go out. A known limit; a flag wearer index would avoid it but is a new table, which
  this release was asked not to add.
