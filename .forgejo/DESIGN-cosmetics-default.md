# "Use in all communities" as a standing choice (charles/fluxer-native#1541)

Branch `fix-cosmetics-default`. Nothing here has been deployed by an agent.

## Why the bug happened

`PUT /users/@me/cosmetics/everywhere` (`CosmeticsService.setCosmeticsEverywhere`) checked the choice,
answered `202 {guild_count, skipped_count, hidden_count}` and queued one `applyCosmeticsEverywhere` job
carrying the community ids the user was in **at that moment** (`getUserGuildIds`). The job wrote each of
those member rows and stopped. Nothing was stored about the user: no default existed, and nothing ran when a
member row was created (`GuildMemberOperationsService.addUserToGuild`, which every join path goes through:
invite, discovery, visits, OAuth bot add, admin add, single-community, operator labs; and
`GuildOperationsService.createGuild`, plain or from a template). A new row was written with every cosmetics
column null. This was a recorded decision ("Communities joined later do not inherit the choice", member
cosmetics spec section 5.6, Q5; personal banners spec section 11), and a test pinned it
(`everywhere_does_not_apply_to_guilds_joined_later`). Charles overruled it on 2026-12-02.

## The default

- **Stored** in `user_cosmetics_defaults` (one row per user, `PRIMARY KEY ((user_id))`): `nameplate_id`
  (instance or community banner) with its `nameplate_source_guild_id`, `name_font_id`, `personal_slot` (the
  slot, not the id, as the everywhere job does) and `flag`. A logical table on the Postgres KV backend; an
  additive `CREATE TABLE IF NOT EXISTS` on Cassandra.
- **Set only by "Use in all communities"** (the everywhere route): every field the request sets becomes that
  field's default; `null` ("remove everywhere") clears that field's default; an omitted field keeps its
  default. A row that ends up naming nothing is deleted. Saving in one community never changes the default.
- **Worn when a member row is created**, before `GUILD_MEMBER_ADD` (join) or before the community starts
  (creation), so the add event and the new community's first state already carry the cosmetics: other
  clients' rows are right without a reload and no `GUILD_MEMBER_UPDATE` follows.
- **Each field is checked on its own** with the ordinary wear check against the new community: a field it
  refuses (banner blocked there, banner deleted, source community left, feature off for the user, the flag
  trait, the personal slot emptied) is left off **there**, and the other fields are still worn. Display
  switches stay display-side: a community that hides personal banners or flags gets the field written and
  shows the fallback (as for any save).
- **Never overwrites**: only at row creation, and only fields the new row does not already set. A later
  choice in one community sticks; the default is never re-applied to existing memberships. Re-joining after
  leaving is a new row, so it wears the default again.
- **Never refuses a join**: any failure is logged (ids only) and the join goes on with nothing worn.
- **Cleared** by: "remove everywhere" (per field); account deletion (row deleted); an admin clearing the
  user's flag everywhere (`clearFlagEverywhere`, so it is not put back on at the next join); leaving, being
  kicked or banned from a community banner's source (`source_left`, before the walk and once more after it,
  so a "set everywhere" racing the leave cannot leave it on).
- **The personal banner is kept by slot**, not by picture: a later re-upload to that slot (a new picture, same
  slot) is what communities joined afterwards wear. Deleting it empties the slot, and nothing is worn.
- **Exported** in the user's data harvest (`user.json` → `name_style_default`).
- **Limits**: none new. Writing the default happens inside the existing rate-limited everywhere route; the
  join adds at most one row read and up to four wear checks (the community banner's adds a gateway membership
  call), no event.

## Community banners worn in other communities

Charles, 2026-12-02: "I want community banners to also be available instance-wide if I click 'apply
everywhere'."

**What happened before this branch: it already worked, except for communities joined later.** The member
cosmetics spec made it a goal (G4: "a banner uploaded by a community can be worn in any community"):
- Server: the wear check refuses a community banner only when the caller is not a member of its source
  (`cosmetics/WearCheck.ts:168-176`, step 2); "set everywhere" writes it to every current community
  (`checkWearEverywhere`, test `everywhere_null_removes_everywhere` wears `SOURCE_BANNER` in all five); the member
  row keeps `nameplate_source_guild_id` server-side; the payload carries only `{id, asset}`
  (`MemberCosmeticsView.ts`, `resolveMemberCosmetics`); leaving, being kicked or banned queues `source_left`
  (`GuildRepository.ts:899` -> `CosmeticsCleanup.enqueueClearForRemovedMember`), deleting a banner or its
  community queues `nameplate_deleted`, a target's blocklist queues `blocked`. All bounded wearer walks.
- Client: the picker lists every community's banners (`fluxer-core/src/selectors/cosmetics.rs:302-360`, one
  section per community in rail order) and "Use in all communities" sends whatever banner is shown
  (`fluxer-ui/src/screens/main/cosmetics_picker.rs:917`, enabled by `can_use_everywhere`, line 1000). Rows
  draw `nameplates/{id}/{hash}` from the payload, whatever its source.
So the screenshot's empty rows were #1541 itself: the community was joined after the button was pressed.

**Added here:**
- The default may hold a community banner (with its source). On join the wear check re-checks membership of
  the source, so it follows only while the user is in it.
- Leaving, being kicked from or banned from the source (`source_left`) also takes the banner off the default,
  before the walk, so a community joined during the walk does not put it back on, and re-joining the source
  later does not resurrect it (the user picks it again). A wearer then shows nothing in that slot (their
  personal banner or flag, if any, is unaffected; there is no "previous choice" to go back to).
- A banner deleted by its community, an admin, or with its community: the existing walk clears every wearer;
  the default keeps the id but the wear check refuses it at the next join (nothing to clean).
- **Unavailable source** (an enforcement `UNAVAILABLE_FOR_EVERYONE[_BUT_STAFF]`, or `UNAVAILABLE_HIDDEN` while
  its deletion is pending: the same rule as community tags, `guild_tag/GuildTagRepository.ts`
  `isGuildUnavailable`): the banner is hidden **display-side** in every other community, and shows again when
  lifted, with no write. Read per source through a 10 s per-process cache (`SOURCE_CACHE_TTL_MS`), so a READY
  with many wearers of a few sources costs a few reads. No member update is re-sent when the enforcement
  changes (as for tags). Member objects already held in the gateway's guild processes keep the banner until that
member is updated or the guild process restarts; READY and member lists built from them show it meanwhile.

**Privacy.** A viewer outside the source receives `{id, asset}` only: no source id or name (tested). The
media path `nameplates/{id}/{hash}` has no community id; another banner of the same community needs its id
and its 32-bit picture hash, and the community's list (`GET /guilds/{g}/nameplates`) is members-only. The
banner id is a snowflake (it encodes when it was uploaded). A community's own name or id is never exposed by
a banner.

**Media.** Unchanged and source-independent: the still (`{hash}.webp`, stored at upload; the stills backfill
covers community banners) and the animation (`a_{hash}.webp?animated=true`) are the same objects and cache
keys for every viewer in every community.

## The two community switches (`nameplate_flags` bits 1 and 4)

Both on the existing `nameplate_flags` field, set with `PATCH /guilds/{g}` and `nameplate_flags_mask` (guarded
by `MANAGE_GUILD`, audited as `GUILD_UPDATE`, one of the community's 4 flips per 10 minutes, as bits 0, 2, 3).
The mask now accepts every non-empty subset of the five bits (1 to 31); a request without a mask still sets
bit 0 alone, so released clients never touch the new bits. Discovery advertises them as
`features.nameplate_switches_external`, and READY lists `nameplate_switches_external` (a new opt-in of the
gateway, `session_ready_dispatch.erl`, sent by the API in `enabled_gateway_features` and turned off with member
cosmetics), so the client can follow its rule of sending only on a live READY's answer.

| Bit | Name | Side | Default | Effect |
|---|---|---|---|---|
| 1 (2) | `HIDE_EXTERNAL_NAMEPLATES` | the community where it is **worn** | clear: shown | display-side: a banner of another community worn here is left out of member objects (fallback: none; a personal banner or flag shown here is unaffected; instance banners and this community's own banners always show). Changing it walks the community's member rows once (as the flag switch does) and re-sends the update of each member wearing a foreign community banner. Nothing is written, nothing is lost. |
| 4 (16) | `NO_WEAR_ELSEWHERE` | the banner's **source** community | clear: members may wear its banners elsewhere (Charles asked for the feature) | wear rule: a wear outside the source is refused (`NAMEPLATE_BLOCKED_IN_GUILD`, "set everywhere" skips those communities and counts them in `skipped_count`, the default no longer follows into new communities). Hidden display-side at once everywhere outside the source (per-process source cache, 10 s). Setting it walks each of the community's banners (at most `max_guild_nameplates`) through its wearer index and clears every membership outside the source (member write + `GUILD_MEMBER_UPDATE`). Clearing it lets members choose them again; nothing comes back by itself. |

Both walks are on the personal-banner job ledger (`external_display:{g}`, `wear_elsewhere:{g}`): recorded before
the guild row is written, removed when the walk finished, re-queued by the per-minute cron otherwise. Bounded
per page (`CLEAR_BATCH_SIZE`), cursor-based, idempotent. The wear-elsewhere walk does nothing if the switch was
turned off again before it ran.

Client placement (Flaxative): Community settings, Moderation, "Name banners", beside "Show personal banners"
and "Show flag banners": **"Show banners from other communities"** (bit 1, inverted) and **"Members may wear
this community's banners in other communities"** (bit 4, inverted), each shown only when the server
advertises `nameplate_switches_external`, sending only its own bit in the mask.

## Races with the everywhere job

The route now writes the default, **then** lists the user's communities a second time and adds any community
joined since the first list to the job (re-checked by the job like every other). A membership made during the
request therefore either reads the new default when it is created, or is in the job. The job's per-field
"latest request" records and the per-community supersede records are unchanged, so a choice made in a
community after the request still wins over the job. The default row itself is read and written under a
per-user cache lock (`cosmetics:default:{user}:lock`).

## Users who pressed "all communities" before this fix

They have no row, so communities they join next show nothing until they press the button again (once).
A backfill is possible but not built here: an operator route like `POST /admin/cosmetics/nameplate-stills/backfill`
(chained worker jobs, a KV progress record, a lock, off unless triggered) that pages through users who wear
any cosmetic and writes a default only for a field that is identical and non-null in **every** current
membership (and, for a community banner, only while they are still in its source). Users with mixed choices
get nothing. Proposed, not implemented: it needs a scan of every user's memberships, and pressing the button
once is cheaper for an instance this size. Charles decides.

## Roll order, mixed versions, rollback

The API image (which also runs the worker) and the gateway image change (one READY opt-in); the media proxy
and the admin panel are untouched. Order: API first, then gateway (any order is safe: the gateway lists the
feature only when the API opts in, and an old gateway simply does not list it, so clients hide the two
switches until both are rolled). Everything else in this branch works with the API alone.
- The table is created at API start-up (additive). An old API process ignores it.
- During the roll, a join served by an old process wears nothing (as today); one served by a new process
  wears the default. An everywhere request served by an old process writes no default (the user keeps the
  previous one, if any) and its job, run by either version, works as before (the job payload is unchanged).
- Rollback: deploy the previous API image. The table stays and is ignored; nothing else is migrated.
- During the roll, an old process refuses masks with bits 1 or 4 (`INVALID_FORM_BODY`, nothing written), ignores
  bit 1 when building member objects and allows wears of a kept-inside banner. **An old cron DROPS** ledger
  entries it cannot parse (`external_display:{g}`, `wear_elsewhere:{g}`: `requeueOverdue` removes a malformed
  entry), and an old worker fails to parse the new job kinds (dead-letter). So **bits 1 and 4 must not be flipped
  until the API/worker roll has finished.** No released client can flip them: the capability needs the new
  gateway's READY, which rolls last; only a hand-made PATCH could.
- Rollback: the stored bits stay but are ignored by the old code (a guild that set bit 4 lets its banners be
  worn elsewhere again; bit 1 stops hiding). Wears of a bit-4 community's banners made while rolled back are
  never walked after re-deploying (they are hidden display-side, not cleared); turning bit 4 off and on again
  re-runs the walk.
- **Stale defaults after a rollback and re-deploy:** a "set everywhere" (or "remove everywhere") handled by old
  code does not touch `user_cosmetics_defaults`, so a default can name an older choice when the fix returns.
  If that matters, wipe the table before re-deploying (everyone then simply presses "Use in all communities"
  once more; nothing else reads it): on Postgres `DELETE FROM fluxer_kv WHERE table_name = 'user_cosmetics_defaults';`
  (the KV table is `fluxer_kv` unless `FLUXER_POSTGRES_KV_TABLE` says otherwise), on Cassandra
  `TRUNCATE user_cosmetics_defaults;`.
- OpenAPI: the everywhere route's description; `nameplate_flags_mask` becomes an integer (1 to 31) instead of an
  enum of seven values; `nameplate_flags` descriptions; `features.nameplate_switches_external`.
- Client: nothing required for the default or for community banners (the everywhere answer's shape is
  unchanged; the picker already offers every community's banners). The two switches need the client change
  above, gated on READY's `nameplate_switches_external`. `hidden_count` now also counts communities hiding a
  chosen banner of another community; the client's line ("N don't show members' own banners; your banner below
  shows there") was written for personal banners and reads wrong in that case (a follow-up client wording).
