# Gateway port to Gleam — design

Fork `charles/fluxer`. Written 2026-12-08 on branch `gateway-gleam-spec`, cut from
`sync-upstream-2026-12-08` (`021021d5e`). Plan: `.forgejo/plans/2026-12-08-gateway-gleam-port.md`.

Nothing here is built. Everything in §3 was established by reading the code; nothing was compiled
or run. Statements that still need a test to confirm them are marked **[to confirm, Task n]**.

## 0. Decided

Charles, 2026-12-08: **port the fork's gateway features to upstream's Gleam gateway.** Upstream
rewrote `fluxer_gateway` from Erlang to Gleam on 2026-11-23 (`41d2d0afb`, #4254) and deleted every
Erlang module the fork had changed. The sync branch takes upstream's gateway unchanged and keeps the
fork's Erlang diff as `.forgejo/gateway-fork-erlang.patch` (38 files). The synced API and the ported
gateway deploy together, once.

### Five findings that change the picture (read before §4)

1. **The fork's guild events are not dropped.** The sync report says the Gleam gateway drops
   unknown guild events. It does not. `guild/dispatch/event.gleam` `normalize/1` accepts any name
   made of `A-Z`, `0-9` and `_`; the "guild dispatch dropped unknown event" warning is only for
   names with other characters. `GUILD_SOUNDBOARD_SOUND_CREATE|UPDATE|DELETE`,
   `GUILD_NAMEPLATES_UPDATE` and `GUILD_TAG_UPDATE` take the default path: guild-wide, to every
   active session. What is missing is the **passive bypass**: `guild/sessions/passive.gleam` sends
   an unlisted event only to active sessions, so a passive session in a large community misses
   them (the Erlang fork listed all five in `session_passive:bypasses_passive_filter/3`).
   **[to confirm, Task 1]**
2. **`VOICE_CHANNEL_EFFECT_SEND` also passes.** The API sends it per listener with
   `dispatchPresence` (`SoundboardSendService.ts:93`). `presence/rpc.gleam` `dispatch` forwards any
   well-formed event name to all of the user's sessions (`protocol.OtherEvent`). No code is needed,
   only a test that pins it. **[to confirm, Task 1]**
3. **The guild copy needs no code either.** The Gleam gateway keeps a guild's properties as raw
   JSON (`guild/data.gleam` `properties: Dict(String, RawJson)`) and merges `GUILD_UPDATE` into them
   (`guild/data/decode.gleam:476`). `nameplate_flags` and the guild's `tag` survive as sent. Members
   are stored as raw wire too, so `cosmetics` (name banner, font, flag, preset) passes through. The
   Erlang rule still holds: the API must send `nameplate_flags` as `0`, never leave it out, because
   the merge keeps old keys. Tests only. **[to confirm, Task 7]**
4. **Presence activities are missing whole, not only game icons.** The Gleam gateway has no
   `activities` anywhere: op 3 drops the key (`gateway/codec.gleam` `presence/1` keeps `status`,
   `afk`, `mobile`, `custom_status`), no presence object carries it, nothing calls
   `validate_activities`. This is the largest part of the port (§4.6): most of the patch's source
   lines and 51 of its 100 tests.
5. **READY would leak two internal keys.** `session/seed.gleam` copies every top-level key of the
   API's session answer into READY except its `internal_fields`. `enabled_gateway_features` and
   `disabled_gateway_features` are not in that list, so today's tree would send both to clients and
   send no `gateway_features`.

Also found: upstream has a **wire epoch guard** (`test/fluxer_gateway/docs/wire_epoch_test.gleam`,
`test/fixtures/wire_epoch*.txt`). It fingerprints 22 message types that cross nodes
(`presence/protocol.gleam` `Input`, `core/session.gleam` `SessionInbox`, ...). Changing one of them
means appending an epoch, and that file would then conflict on every upstream sync. The design
below changes none of them (Decision D4).

## 1. Goal

A gateway image built from the fork's tree that gives Flaxative and the web app everything the
Erlang fork gateway (`fluxer-gateway:2026.1120.185209-sb.7ee00f0f0`) gave them, on upstream's Gleam
code, with a diff small enough that the next upstream sync is routine.

### Non-goals

- No new feature and no wire change. A client must not be able to tell the gateways apart, except by
  JSON key order (§2).
- No change to the API's side of any contract. The API on the sync branch is merged and tested.
- No multi-node correctness for presence activities (D5). The fork runs one gateway replica.
- Stage channels, the bouncer role and clustering: upstream features, left at upstream's defaults.

## 2. Acceptance

"Byte-compatible" means **equal as JSON values**. The Erlang gateway encoded maps in its own key
order; the Gleam gateway builds presence objects in alphabetical order. No client depends on key
order (Flaxative decodes with serde).

1. READY carries `gateway_features` equal to the fixture lists (§4.2) and carries neither
   `enabled_gateway_features` nor `disabled_gateway_features`.
2. A passive session in a large community receives the five fork guild events (§4.1).
3. Identify with bit 30 sends `unread_counts_capable: true` on the session RPC; without it the key
   is absent (§4.3).
4. `tag` appears on partial users and presence users under the rules of §4.5 and never as
   `"tag": null` on a user others receive.
5. Op 3 and Identify `activities` are validated by the API and shown to others under the rules of
   §4.6; no presence object ever carries `steam_app_id`.
6. No log line or crash report pairs a user with a Steam app id (§4.7).
7. Upstream's own gateway suite passes unchanged, including `wire_epoch_test`.
8. The hook inventory test passes (§7): every fork hook is still called from upstream code.

## 3. What exists

### 3.1 The Erlang fork (the patch)

38 files: 27 Erlang source files, one `Cargo.lock` (a dependency bump, moot: the NIF crate is
gone) and 10 eunit modules with 100 tests. By feature:

| Feature | Erlang source | eunit |
| --- | --- | --- |
| Guild events and passive bypass | `event_atoms.erl`, `session_passive.erl` | `member_cosmetics_features_tests`, `guild_tags_features_tests` |
| READY `gateway_features` | `session_ready_dispatch.erl` | the six `*_features_tests` |
| Unread identify bit | `session_manager_shard_drain.erl` | `unread_counts_features_tests` |
| `nameplate_flags` | `guild_data_normalize.erl` | `personal_nameplates_`, `flag_banners_features_tests` |
| `tag` | `user_utils.erl`, `utils.erl`, `presence_payload.erl`, `presence_broadcast.erl`, `presence_update.erl`, `presence_connect.erl`, `guild_presence.erl`, `guild_user_data.erl`, `session_manager_shard_drain.erl` | `guild_tags_features_tests` |
| Activities | `presence_activities.erl` (new), `presence_activities_validation.erl` (new), `gateway_handler_dispatch.erl`, `presence.erl`, `presence_update.erl`, `presence_payload.erl`, `presence_broadcast*.erl`, `presence_session.erl`, `session*.erl`, `guild_presence*.erl`, `guild_member_list_write.erl` | `presence_activities_tests`, `game_icons_rpc_fixture_tests`, `game_icons_features_tests` |
| Redaction | `presence_crash_report_filter.erl` (new), `format_status/1` in `presence.erl`, `session.erl` | `presence_crash_report_filter_tests` |

The branch `feat-preset-banners` (worktree `~/src/fluxer-server-wt/feat-presets`, `251290550`) adds
one more gateway touch: `preset_banners` as the last entry of `opt_in_gateway_features/0`, with
`preset_banners_features_tests.erl`. Nothing else on that branch touches the gateway.

### 3.2 The Gleam gateway (as merged)

- **Guild events.** API `guild.dispatch` RPC -> `guild/dispatch.gleam` `handle/4` ->
  `event.normalize` -> `run_regular`: adds `guild_id`, applies the event to the guild state when it
  is a known mutating one, selects recipients (`event.scope`: an unlisted name is `GuildWide`),
  filters through `passive.should_receive`. `passive.gate/1` (used by `dispatch/indexed.gleam`) and
  the private `bypasses/3` decide what passive sessions get.
- **User events.** API `presence.dispatch` RPC -> `presence/rpc.gleam` `dispatch` -> every presence
  inbox of the user as `UserDispatch` -> the user's sessions.
- **READY.** `session/manager/shard.gleam` `fetch_seed` calls the `session` RPC and
  `session/seed.gleam` `from_api`, which builds `ReadyData.fields` from the answer's top-level keys.
  `session/ready.gleam` `assemble` adds `guilds`, `presences`, `users`, `session_id`, ... and
  replaces the keys in `replaced_fields`.
- **Identify.** `gateway/identify.gleam` reads `flags` into `IdentifyFlags` (bits 1, 2, 3 and
  upstream's new bit 4, `STAGE_CHANNELS`). `fetch_seed` adds `thread_channels_capable` and
  `guild_visits_capable` with `add_flag`.
- **Users.** Three places normalise a user to the partial-user key list: `core/guild_create.gleam`
  (READY `users`, from members, relationships and DM recipients), `guild/user_data.gleam` (does a
  member's stored user differ from a message author or a presence's user), `presence/profile.gleam`
  (the user object of every presence; a typed field list). A member's own user is stored as raw
  wire and not filtered.
- **Presence.** One process per user (`presence/server.gleam`, pure core `presence/state.gleam`).
  Custom status is per user, validated through an effect, and published as pre-encoded bytes:
  `Published(display, custom_status_key, custom_status_wire)` decides whether anything changed;
  `presence/event.gleam` `status_changed` builds the wire with `presence/payload.gleam`
  `status_wire`. The guild side re-encodes from parts: `guild/presence/row.gleam` `Row` holds
  status, mobile, afk, custom status and user, and `fields/1` builds guild `PRESENCE_UPDATE` and
  member list rows.
- **Tests.** gleeunit, about 75,000 lines. `test/fluxer_gateway_test.gleam` runs every module under
  `test/`, filtered by `FLUXER_TEST_ONLY` (comma-separated path fragments). Scenario tests use the
  harnesses in `test/support/` (`gateway_harness`, `gateway_api_stub`, `presence_api_stub`,
  `guild_fixture`, `session_harness`). `scripts/gleam.sh test` builds the Rust NIF first.

### 3.3 The fork's API (what the gateway must forward)

- `guild.dispatch` with the five event names. Payloads: the soundboard sound response or
  `{guild_id, sound_id}`; `{guild_id, nameplates}` (`CosmeticsService.ts:418`);
  `{guild_id, tag}` (`GuildTagService.ts:120`).
- `presence.dispatch` with `VOICE_CHANNEL_EFFECT_SEND` (`SoundboardSendService.ts:93`).
- Session RPC answer: `enabled_gateway_features` (`RpcService.ts:265`, five names today, six with
  preset banners) and, when any is off, `disabled_gateway_features` (`RpcService.ts:242`).
- Session RPC request: reads `unread_counts_capable === true` (`RpcService.ts:399`).
- `validate_activities` RPC (`RpcService.ts:679`): request `{type, user_id, activities}`, answer
  `{activities}`; shared fixtures `packages/constants/fixtures/game_icons/validate_activities_*.json`.
- `tag` on partial users, `null` on the session's own user when none is worn; a `USER_UPDATE`
  leaves `tag` out only when the API could not read tags ("keep what you hold").

### 3.4 The client (read-only, `~/src/fluxer-native` at `origin/settings` `0de242cfe`)

Fixtures the wire must match as JSON:

- Events: `fixtures/gateway/guild_soundboard_sound_{create,update,delete}.json`,
  `fixtures/gateway/voice_channel_effect_send.json`, `fixtures/cosmetics/guild_nameplates_update.json`,
  `fixtures/gateway/guild_tag_update_forked.json`,
  `fixtures/guild_tags/guild_tag_update{,_removed}_event.json`.
- READY: `fixtures/cosmetics/flags/ready_gateway_features.json`,
  `fixtures/guild_tags/ready_gateway_features.json`, `fixtures/gateway/ready_game_icons.json`,
  `fixtures/gateway/ready_personal_nameplates.json`, `fixtures/dailyuse/ready_unread_counts.json`.
- Activities: `fixtures/gateway/op3_presence_activity{,_steam}.json`, `op3_presence_no_activity.json`,
  `presence_update_activity*.json` (eight files), `member_list_update_activities.json`,
  `ready_presences_activities.json`.
- Tags and banners: `fixtures/guild_tags/{member_with_tag,user_with_tag,guild_with_tag}.json`,
  `fixtures/cosmetics/flags/guild_with_nameplate_flags_{4,5}.json`.
- Identify: `crates/fluxer-proto/src/gateway/identify.rs:19`, `IDENTIFY_FLAGS = 14 | (1 << 30)`.

The client reads each capability from the last live READY's `gateway_features`; a READY without the
list means "none" (`crates/flaxative-core/src/session.rs:135-205`).

## 4. The design, per feature

All fork code lives in **`fluxer_gateway/src/fluxer_gateway/fork/`**, tests in
`fluxer_gateway/test/fluxer_gateway/fork/`, fixtures in `fluxer_gateway/test/fixtures/fork/`.
Upstream modules get one-line calls into it (the hooks, listed in §7).

### 4.1 Guild events and the passive bypass

- **Where.** New `fork/events.gleam`: `passes_passive(name) -> Bool`, true for the five guild event
  names. Hooks in `guild/sessions/passive.gleam`: `gate/1` answers `Everyone` and `bypasses/3`
  answers `True` when it says so.
- **Wire.** The API's payload with `guild_id` set by the gateway (the API sends the same id).
- **Tests** (intent of `guild_nameplates_update_atom_round_trips`, `passive_session_forwards_*`,
  `guild_tag_update_atom_round_trips`, `passive_session_receives_guild_tag_update`): each of the
  five reaches an active session and a passive session of a community over the passive threshold,
  JSON-equal to its fixture; a lowercase name is accepted; `VOICE_CHANNEL_EFFECT_SEND` through
  `presence.dispatch` reaches every session of the user and no one else.

### 4.2 READY `gateway_features`

- **Where.** New `fork/gateway_features.gleam`:
  - `always_on() = ["presence_activities", "member_cosmetics", "game_icons"]`
  - `opt_in() = ["personal_nameplates", "flag_banners", "guild_tags",
    "nameplate_switches_external", "unread_counts", "preset_banners"]`
  - `list(enabled, disabled)`: `always_on` then each `opt_in` entry that `enabled` names, in the
    gateway's order, less everything `disabled` names.
  - `ready_fields(fields)`: removes the two API keys and appends `gateway_features`.
  One hook in `session/seed.gleam` `from_api`, on the `ready_fields` pipeline.
- **Wire.** `gateway_features`: array of strings, always present (bots too, as in Erlang). A
  non-list value for either API key reads as empty.
- **Preset banners.** `preset_banners` is in `opt_in` from the start, last. The API on the sync
  branch does not name it yet, so nothing changes until `feat-preset-banners` merges; that branch
  then drops its two Erlang gateway files and brings only its fixture test (§9).
- **Tests** (intent of the six `*_features_tests` and `preset_banners_features_tests`): opt-in only
  when named; unknown and duplicate names in `enabled` add nothing; disabled removes always-on and
  opt-in entries alike; the gateway's order whatever order the API uses; both keys absent from
  READY; equality with every `ready_gateway_features.json` under
  `packages/constants/fixtures/{flag_banners,guild_tags,nameplate_switches}/`.

### 4.3 Unread counts identify bit

- **Where.** `gateway/identify.gleam`: `flag_unread_counts = 0x4000_0000`;
  `core/session.gleam` `IdentifyFlags` gains `unread_counts: Bool` (three construction sites:
  `core/session.gleam`, `gateway/identify.gleam`, `guild/sessions/connect.gleam:395`);
  `session/manager/shard.gleam` `fetch_seed` gains
  `|> add_flag("unread_counts_capable", identify.flags.unread_counts)`.
- **Wire.** Session RPC request key `unread_counts_capable: true`, absent otherwise. The read state
  keys `unread_count` and `unread_through` are the API's and pass through READY untouched
  (`filter_read_states` drops whole rows only).
- **Registry.** Upstream took bit 4 (`STAGE_CHANNELS`) in this sync; bit 30 is still free.
- **Tests** (intent of `identify_bit_30_sets_unread_counts_capable`,
  `unread_counts_capable_reads_bit_30`): the decoder sets the flag for `1 << 30` and for
  `14 | (1 << 30)`, not for `14`; a scenario test sees the key on the stubbed session RPC; a READY
  whose read states carry the two keys delivers them unchanged.

### 4.4 `nameplate_flags`, guild `tag`, member `cosmetics`

No source change (finding 3). Tests only, from the shared fixtures: `nameplate_flags` 1, 4, 5, 8
and 13 survive guild load, READY and `GUILD_CREATE` as integers; a `GUILD_UPDATE` with
`nameplate_flags: 0` leaves `0` in the stored guild; a guild's `tag` object survives; a member's
`cosmetics` (`nameplate`, `personal`, `flag`, font keys, `preset`) survives guild load,
`GUILD_MEMBER_UPDATE` and the member list. If one fails, the fix goes in `fork/` with a hook.

### 4.5 `tag` on users

- **Where.** New `fork/user_tag.gleam`: `normalize(raw) -> Absent | Off | Worn(bytes)` (an object
  with string `guild_id` and `text` and a `badge` that is `null` or an object, rebuilt from the known
  keys `guild_id`, `text`, `badge.{emoji_id, emoji_name, animated}`; `null` is `Off`; anything else
  is `Absent`). Hooks:
  - `core/guild_create.gleam` `partial_fields`: append `tag` when `Worn` and not restricted.
  - `presence/profile.gleam`: a `Tag` field after `System` in `wire_order`; the wire carries it only
    when `Worn` and not restricted; `apply_update` keeps the held tag when the update has no `tag`
    key and counts a tag change as `differs`.
  - `guild/user_data.gleam`: `refresh_author` (an API partial user): `tag` absent is "unchanged",
    `null` is "off", an object is "set". `refresh_user` (a presence's user, a whole user): absent is
    "off". The stored member user never keeps `"tag": null`.
- **Wire.** `"tag": {"guild_id", "text", "badge"}` on READY `users`, presence users, member users,
  DM recipients. Never `null` on a user others receive. The session's own READY `user` and its own
  `USER_UPDATE` pass through as the API sent them (`null` allowed).
- **Tests** (intent of the 21 `guild_tags_features_tests` cases): keep a well-formed tag; drop
  unknown keys and malformed tags; absent stays absent; a null takes the tag off member copies (by
  message author and by user update) and sends `GUILD_MEMBER_UPDATE`; an update without the key keeps
  the tag; a restricted profile shows none and takes it off member copies; a tag change alone is a
  user change and publishes; fixtures `user_with_tag.json`, `member_with_tag.json`.
- **Not covered.** `voice/stage/audience_list.gleam:342` has its own partial-user list (stage
  audiences, new upstream). Stage audience entries show no tag. Follow-up, not in this port.

### 4.6 Presence activities and game icons

**Rules (unchanged from Erlang).** At most one entry. Only type 0 (playing) is kept; other
non-negative types are dropped; any other shape is invalid and clears. `name` 1..384 bytes;
`started_at` optional, a non-negative integer. Client input keeps a `steam_app_id` in
1..4294967295 and never an `icon`. The API's answer keeps a well-formed `icon` (`source: "steam"`,
`hash` 16 lowercase hex, optional `cover` 16 lowercase hex; a bad cover drops the cover, any other
unknown member drops the icon) and never `steam_app_id`. A user's activities are those of the
session that set its own most recently, among sessions showing online, idle or dnd. Nothing is
shown while the user shows offline or invisible, or when the profile is restricted. Unchanged input
costs no RPC; input the API refuses clears and is remembered.

**Shape in Gleam (Decision D5: a side table, not a mirror of custom status).**

- `fork/activities.gleam` (pure): `parse_input`, `parse_validated`, `merge`, `visible`,
  `request_json`, `parse_response`. Ports `presence_activities.erl` and
  `presence_activities_validation.erl`.
- `fork/activities_store.gleam`: one node-local ETS table (through `util/table.gleam`), rows
  `{user, session_id} -> {input, validated, seq}` and `{user} -> shown bytes`.
- **In (session side).**
  - `gateway/codec.gleam` `presence/1` passes an `activities` key through.
  - `session/server.gleam` `apply_presence`: before `presence_link.push_update`, call
    `fork_activities.op3(user, session, raw)`. It parses, compares with the stored input, and when
    it changed calls `validate_activities` (deadline 2 s; an error stores none), then writes the row.
    The session process waits for that call. The `Update` that follows makes the presence publish.
  - `session/manager/shard.gleam` `fetch_seed`: after `seed.from_api` succeeds, the same call with
    Identify's `presence.activities`.
- **Out (presence side).**
  - `presence/state.gleam` `publish`: `fork_activities.shown(user, sessions, restricted, display)`
    merges the rows of the listed sessions, prunes rows of sessions that are gone, stores the shown
    bytes and returns them; they are appended to `custom_status_key`, so `Published` changes when the
    activities do. No new field, no new message.
  - `presence/state.gleam` `removed`: forget the rows of the sessions that left.
  - `presence/payload.gleam` `status_wire` gains an `activities` argument;
    `presence/event.gleam` `status_changed` reads the shown bytes for its user;
    `forced_offline_wire` gains `"activities":[]`.
  - `session/guilds.gleam` `session_presence`: add `activities`.
- **Guild side.** `guild/presence/row.gleam`: `Row` and `Display` gain `activities` (read from the
  presence's wire, empty when offline or restricted); `list_relevant_change` and `fields/1` include
  it. This is what puts activities on guild `PRESENCE_UPDATE`, the member list and
  `PRESENCE_UPDATE_BULK`, and what resyncs member lists when only the activity changes.
- **Wire.** `"activities": [...]` on every presence object, `[]` when none (as Erlang; upstream
  servers send no key, and the client accepts both). Entry: `{type: 0, name, started_at?, icon?}`.
- **Differences from Erlang, deliberate.**
  1. Validation runs in the session process, before the presence update, not in the presence
     process after it. An Identify that carries activities waits for one RPC (at most 2 s) before
     READY. Erlang validated after connect.
  2. Activities do not cross nodes: a presence process on another node than the session sees none,
     and a session handed to another node loses its activities until the client's next op 3.
     Erlang carried them in the session's transfer state.
- **Tests.** `presence_activities_tests` (46 cases) ported one for one against the pure module; the
  two `game_icons_rpc_fixture_tests` against the shared fixtures; scenario tests for: op 3 with a
  Steam id -> the stub sees the fixture request -> viewers get the icon and no app id; unchanged
  input -> no second RPC; refused input -> cleared, remembered; invisible -> hidden; two sessions ->
  the latest set wins, and closing it falls back to the other; Identify with activities; a member
  list resync on an activity-only change; guild `PRESENCE_UPDATE` and READY `presences` carry them.

### 4.7 Redaction

- **Where.** `fork/redact.gleam` plus a small Erlang module
  `fluxer_gateway/src/fluxer_gateway_fork_redact.erl` (a logger primary filter must be an Erlang
  fun; upstream has no `.erl` under `src/` today, and Gleam compiles one placed there). Installed
  from `app/application.gleam` at start, idempotent.
- **Rule.** The Erlang filter redacted by map key (`activities`, `activities_input`). Gleam state is
  tuples, so the key rule no longer finds it. The filter walks the `proc_lib` crash report's
  `messages`, `error_info` and `dictionary`, and a `gen_server`/actor terminate report's last
  message, reason and state: a map with a binary key `activities` or `steam_app_id` has that value
  replaced; **any binary containing `steam_app_id` is replaced whole** (this covers raw frames and
  raw JSON). It never throws; an event it cannot read passes unchanged.
- The side table keeps activities out of the session and presence state, so their state dumps
  hold none. The op 3 frame in a mailbox is what the filter is for.
- **Tests** (intent of `presence_crash_report_filter_tests` and `format_status_redacts_activities`):
  a crash report and a terminate report lose every app id; other events are untouched; the filter
  never throws on odd terms; install twice is fine; a handler receives the redacted event.

## 5. End-to-end verification without a real server

1. **Shared contract fixtures.** New directory `packages/constants/fixtures/gateway_port/`:
   `session_answer_features.json` (the feature keys of a session RPC answer) and
   `session_request_unread.json`. An API vitest (`GatewayPortContract.test.ts`, in-memory harness)
   asserts the API produces and accepts exactly these; a Gleam test feeds the same files to the
   gateway through `gateway_api_stub`. `validate_activities_*.json` already work this way. A change
   on either side breaks one of the two tests.
2. **Gateway scenario tests** with upstream's harness: a websocket client identifies against the
   stubbed API and the test asserts READY, the events of §4.1, presences and the stub's recorded
   requests.
3. **Client fixtures.** The `d` objects of the client fixtures in §3.4 are copied to
   `fluxer_gateway/test/fixtures/fork/` with a `SOURCE` file naming `0de242cfe`, and compared as
   JSON with what the gateway sends.
4. **Not done by agents.** No test contacts `fluxer.forked.io`. A run of the CI-built image against
   a copy of the instance, with Flaxative pointed at it, is Charles's optional step before deploy
   (§8).

## 6. Build and CI

- The fork's image build is `.forgejo/workflows/build-images.yaml` (`gateway` ->
  `fluxer_gateway/Dockerfile`, context the repository root). Upstream's new Dockerfile needs
  `packages/markdown_parser/rust` and downloads Gleam 1.19.2; the build stage is now Erlang 29.1.3,
  Rust 1.100.1. **[to confirm, Task 13]** that the runner's context and cache settings still fit,
  and `.forgejo/tests/build_images_workflow.test.sh` still passes.
- The Dockerfile copies only `fluxer_gateway/src`, so `fork/` and the `.erl` file are in the image
  with no Dockerfile change. Tests are not in the image.
- CI gains one step before the gateway image build: the fork's tests only
  (`FLUXER_TEST_ONLY=fork/,wire_epoch scripts/gleam.sh test`), in the Dockerfile's build stage.
  The full suite runs locally in Task 14, not on every push (Question 5).
- Local runs use a toolchain image made from the first lines of the gateway Dockerfile (Erlang,
  Gleam, Rust, gcc), built once by Task 1, never pushed. Never the root `pnpm typecheck`.

## 7. Upstream-sync notes

- **One directory.** `fork/` is fork-only; upstream never touches it.
- **Hooks.** Each upstream file gets the smallest call that works. The whole list:

  | Upstream file | Hook |
  | --- | --- |
  | `guild/sessions/passive.gleam` | `gate/1`, `bypasses/3`: `fork_events.passes_passive` |
  | `session/seed.gleam` | `from_api`: `fork_features.ready_fields` |
  | `gateway/identify.gleam`, `core/session.gleam`, `guild/sessions/connect.gleam` | `IdentifyFlags.unread_counts` |
  | `session/manager/shard.gleam` | `add_flag("unread_counts_capable", ...)`; activities at Identify |
  | `core/guild_create.gleam` | `partial_fields`: `tag` |
  | `guild/user_data.gleam` | `differs`, `refresh`: `tag` |
  | `presence/profile.gleam` | `Tag` field, `apply_update` |
  | `gateway/codec.gleam` | `presence/1`: `activities` |
  | `session/server.gleam` | `apply_presence`: `fork_activities.op3` |
  | `session/guilds.gleam` | `session_presence`: `activities` |
  | `presence/state.gleam` | `publish`, `removed`, `user_update` |
  | `presence/payload.gleam`, `presence/event.gleam` | `activities` in the wire |
  | `guild/presence/row.gleam` | `activities` in `Row`, `Display`, `fields` |
  | `app/application.gleam` | install the log filter |

- **Hook inventory test.** `fork/hooks_test.gleam` reads each file above and asserts the hook's
  call text is there. A merge that takes upstream's side of a conflict fails this test by name
  instead of silently switching a feature off.
- **Wire epoch.** No type in `wire_epoch_test`'s list changes, so `test/fixtures/wire_epoch*.txt`
  stay upstream's. If a later change must touch one, stop and ask.
- **Registries to re-check each sync:** identify bit 30; the event names; the `gateway_features`
  names; READY keys `gateway_features`, `enabled_gateway_features`, `disabled_gateway_features`;
  the presence key `activities`; the user key `tag`. If upstream adds its own `activities` to
  presences, the fork's side table goes and the fork keeps only its validation and icon rules.
- `.forgejo/SYNC-NOTES.md`: the per-feature gateway sections are rewritten to name the Gleam hooks
  (Task 14). `.forgejo/gateway-fork-erlang.patch` stays until the first deploy is confirmed.

## 8. Deploy and rollback

- **Order.** One rollout: API (and worker), gateway, media-proxy, app-proxy, admin, all from the
  same `main` commit, after the port is merged into the sync branch and the sync branch into `main`.
  The API first or together; never the Gleam gateway against the pre-sync API (that pairing was
  never examined; upstream wrote the Gleam gateway against its own newer API).
- **Gateway configuration changes.** The Gleam gateway reads a different environment than the
  Erlang one (`config/settings.gleam`: `FLUXER_GATEWAY_API_RPC_ENDPOINT`, `FLUXER_NATS_URL`,
  `FLUXER_GATEWAY_STATUS_PORT`, `FLUXER_GATEWAY_CLUSTER_ENABLED`, ...), exposes 8080, 8081 and 8082,
  and has its own entrypoint and health check. Task 14 writes the manifest changes as a patch file
  (`.forgejo/k8s-changes-gateway-gleam.patch`) from upstream's Helm chart and env reference. They are
  not verified against the live manifests: agents do not read them.
- **Single replica, cluster off, strategy Recreate** for the gateway deployment. Two gateway pods
  that find each other would hand sessions over, and activities do not cross nodes (§4.6).
- **Clients.** Every websocket drops once (the gateway restarts). Flaxative and the web app
  reconnect and re-identify. Flaxative's Identify presence can carry its activities
  (`crates/fluxer-proto/src/gateway/identify.rs:118`); whether it does on every reconnect is for
  Task 12 to read in the client.
- **Rollback.** All fork images back to the pre-sync tags together (gateway
  `2026.1120.185209-sb.7ee00f0f0`), manifests back to the pre-sync ones. No mixed state is
  supported as a rollback target: the Erlang gateway against the synced API is expected to work but
  was never run. No data migration is involved in the gateway; the API's rollback rules are in
  `DEPLOY-upstream-2026-12-08.md`.
- **Checks after deploy** (Charles, with Flaxative): READY lists the eight features (nine once preset banners merge); play a
  soundboard sound; change a name banner and a community tag from a second account while the first
  sits passive in a large community; start a Steam game and see icon and cover from a second
  account; the rail shows unread numbers; the gateway log holds no `steam_app_id`.

## 9. Preset banners

`feat-preset-banners` was cut from the pre-sync `main` and still edits Erlang. After this port
merges, that branch rebases onto the synced `main`, **drops** `session_ready_dispatch.erl` and
`preset_banners_features_tests.erl`, and adds one Gleam test,
`fork/preset_banners_test.gleam`, against its `packages/constants/fixtures/preset_banners/` files
(READY list with `preset_banners` last; `cosmetics.preset` passes through a member). The opt-in
name is already in the gateway by then (§4.2).

## 10. Risks and what could not be verified

1. **Nothing was run.** Findings 1 to 3 rest on reading `event.gleam`, `passive.gleam`,
   `presence/rpc.gleam` and `guild/data/decode.gleam`. Task 1 proves or disproves them first; if a
   fork event turns out to be dropped somewhere, Task 3 grows.
2. **`presence/state.gleam` is 1,800 lines and property-tested.** The key trick (activities bytes
   appended to `custom_status_key`) relies on the key being used for equality only. It is carried
   through the handoff codec as bytes; **[to confirm, Task 10]** nothing parses it.
3. **`guild/presence/row.gleam` `to_presence` drops the wire.** A row turned back into a presence
   loses its activities unless that function is taught to keep them. **[to confirm, Task 11]** where
   that path is used (guild move, reconcile).
4. **The session process waits for the validation RPC.** Two seconds at worst, on a game start or
   stop. If the API is down, each changed op 3 costs the deadline once; the stored input stops
   repeats.
5. **Suite duration and memory are unknown.** Task 1 measures a full run and sets the per-task
   test filter.
6. **Deployment configuration** for the Gleam gateway is derived from upstream's chart, not tested.

## 11. Decisions

| # | Decision | Alternative |
| --- | --- | --- |
| D1 | Fork code in `fork/`, one-line hooks in upstream modules, a hook inventory test | Edit upstream modules in place |
| D2 | "Byte-compatible" is JSON equality | Reproduce Erlang's key order |
| D3 | `gateway_features` is computed where READY's fields are built (`seed.gleam`) | In `ready.gleam` `assemble` |
| D4 | No change to any wire-epoch type | Append a fork epoch and re-do it on every sync |
| D5 | Activities in a node-local side table with hooks; validation in the session process | Mirror custom status through about 12 upstream modules, the handoff codec and a new epoch (Question 1) |
| D6 | `IdentifyFlags.unread_counts`, as upstream's own flags | A raw flags integer kept on `Identify` |
| D7 | `preset_banners` is an opt-in name from the first commit | Wait for `feat-preset-banners` |
| D8 | Redaction blanks any binary containing `steam_app_id` | Redact by structure only |
| D9 | One integration branch `gateway-gleam-port`, one fork PR into `sync-upstream-2026-12-08` | Commit on the sync branch directly |
| D10 | Always send `"activities": []` | Leave the key out when empty, as upstream presences do |

## 12. Questions for Charles

1. **Activities: side table or full mirror?** The side table keeps the diff to hooks and leaves
   upstream's cross-node types alone, but activities do not cross gateway nodes.
   *Recommended: side table*, with the gateway kept at one replica, cluster off.
2. **May the sync deploy before the activities waves are merged?** The waves are ordered so the
   small features land first. *Recommended: no. One deploy with everything; an interim gateway
   would switch "Playing" off for everyone.*
3. **Is JSON equality enough, or must key order match the Erlang gateway?**
   *Recommended: JSON equality.* No known client reads key order.
4. **Rollback target.** *Recommended: all images back to the pre-sync set together*; do not plan
   on the Erlang gateway under the synced API.
5. **Gateway tests in the fork's CI.** *Recommended: the fork's tests and the wire-epoch test on
   every gateway image build; the full upstream suite only locally, in the last task and on each
   upstream sync.*
6. **The Erlang patch file.** *Recommended: keep `.forgejo/gateway-fork-erlang.patch` until the
   first deploy is confirmed, then delete it in a follow-up commit.*
