# Gateway Port to Gleam — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** The fork's gateway features work again on upstream's Gleam gateway: the soundboard, name
banner and community tag events reach passive sessions; READY carries `gateway_features`; identify
bit 30 reaches the session RPC; `tag` is on partial users and presences; presence activities with
game icons are parsed, validated, shown and kept out of logs. Then the synced API and the ported
gateway deploy together.

**Architecture:** All fork code in `fluxer_gateway/src/fluxer_gateway/fork/`, called from upstream
modules through one-line hooks. A hook inventory test fails when a merge loses one. No type listed
in upstream's wire epoch guard changes. Presence activities live in a node-local side table: the
session validates and writes, the presence reads when it publishes.

**Tech stack:** Gleam 1.19.2 on Erlang/OTP 29.1.3, gleeunit, upstream's scenario harness
(`test/support/`); one small Erlang module for the log filter; TypeScript and vitest for one API
contract test. **No new dependency.** A task that finds it needs one stops and reports.

**Spec:** `.forgejo/specs/2026-12-08-gateway-gleam-port-design.md` (cited as *spec §n*, its
decisions as *D1–D10*). The Erlang reference is `.forgejo/gateway-fork-erlang.patch` (*the patch*; deleted 2026-12-10,
readable with `git show 83ebb4fd8:.forgejo/gateway-fork-erlang.patch`).

## Global constraints

- **Repository.** Charles's checkout `~/src/fluxer-activities` (remote `origin` = `charles/fluxer`
  on `git.forked.io`). Its working tree and existing branches are never touched. Work happens in
  worktrees added from it. Never `git stash`.
- **Branches.** The orchestrator cuts **`gateway-gleam-port`** from `gateway-gleam-spec` (which is
  `sync-upstream-2026-12-08` plus these two documents). Task branches `gwport-<N>-<slug>` are cut
  from it; worktrees `~/src/fluxer-server-wt/gwport-<N>`
  (`git -C ~/src/fluxer-activities worktree add ~/src/fluxer-server-wt/gwport-<N> -b gwport-<N>-<slug> gateway-gleam-port`).
  If `sync-upstream-2026-12-08` moves, the orchestrator merges it into `gateway-gleam-port` between
  waves, never during one.
- **Agents commit only.** No push, no pull request, no issue, no comment, no CI dispatch. The
  orchestrator reviews each branch, runs the checks, merges it into `gateway-gleam-port` (`--no-ff`)
  and removes the worktree. **Upstream's AI policy (the repository's `CLAUDE.md`) forbids AI pull
  requests on `fluxerapp/fluxer`: never open one.** The one fork PR is Task 14's, on
  `git.forked.io`. It is not merged and nothing is deployed: both are Charles's.
- **Commits.** Author as the repository is configured. Trailer
  `Co-Authored-By: Claude <the implementing model> <noreply@anthropic.com>`. Planning and reviews
  run on Fable, code tasks on Opus.
- **No real services.** Never contact `fluxer.forked.io` or any deployed instance. Never read
  `~/projects/fluxer`, its secrets, the cluster's manifests, the keyring or a real profile. Gateway
  tests use upstream's in-process harness and API stubs; API tests use the in-memory harness.
- **Toolchain in Docker, nothing on the host.** No global install of any kind (`cargo install`,
  `npm -g`, a host Gleam or Erlang). **Never run the root `pnpm typecheck`** or
  `tools/ci/run.sh typecheck` (it installs `wasm-bindgen-cli` globally); use
  `pnpm --filter <pkg> run typecheck`. Gateway commands run in the toolchain image Task 1 builds
  (the gateway Dockerfile's build stage up to and including the two `COPY --from=rust` lines:
  Erlang 29.1.3, Gleam 1.19.2, Rust 1.100.1, gcc), tagged `fluxer-gateway-toolchain:local`, never
  pushed. Deploy images are built only by the fork's CI.
- **The gateway command** (Task 1 confirms it and records the final form in its report; later tasks
  use that form):
  ```sh
  docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/tmp/cargo \
    -e FLUXER_TEST_ONLY="<fragments>" \
    -v "<worktree>":/usr/src/app -w /usr/src/app/fluxer_gateway \
    fluxer-gateway-toolchain:local scripts/gleam.sh test
  ```
  `FLUXER_TEST_ONLY` is a comma-separated list of path fragments (`test/fluxer_gateway_test.gleam`
  `selected/1`). Build output stays in the worktree (`fluxer_gateway/build`, `priv`,
  `rust/target`); it is never committed.
- **Checks per task:** `gleam format --check src test`; `scripts/gleam.sh build` with no warning in
  a file the task touched; the task's own tests; the upstream test modules of every upstream file it
  touched (named in the task); `fork/hooks_test` and `wire_epoch_test`. Task 14 runs the whole suite.
- **Tests first.** Each task writes its tests, sees them fail for the stated reason, then writes the
  code. A test that passes before the code is written is reported, not deleted.
- **Hooks are one call.** An upstream file gets the smallest edit that works: a call into `fork/`,
  or a field. No reformatting, no renaming, no moved code in upstream files. Every hook is added to
  `fork/hooks_test.gleam` in the same commit.
- **No wire-epoch type changes** (spec D4). The 22 types are listed in
  `test/fluxer_gateway/docs/wire_epoch_test.gleam` `cross_node`. A task that cannot avoid one stops
  and reports.
- **Fixtures.** Shared server fixtures (`packages/constants/fixtures/*`) are vendored by the client
  byte for byte: read them, never edit them. New shared files go in
  `packages/constants/fixtures/gateway_port/`. Copies of client fixtures go in
  `fluxer_gateway/test/fixtures/fork/` with a `SOURCE` file naming the client commit (`0de242cfe`,
  `origin/settings` of `~/src/fluxer-native`, read with `git show`, never checked out or changed).
- **Privacy.** No test, log line or `Debug` output added by this work pairs a user id with a Steam
  app id or an activity name.
- **Resources.** At most 3 gateway agents compiling at once (each builds the Rust NIF once per
  worktree). Check `free -g` (at least 20 GB available) and `df -h /home` (at least 100 GB free)
  before a wave. No binaries or large logs in `/tmp` or the scratchpad; scratch files in
  `/tmp/claude-1000/s/836829012402/scratchpad/gwport-<N>/`. Remove build artefacts made outside the
  worktree when done.
- **If the plan is wrong against the real code,** do the closest correct thing and report exactly
  what and why. A task that believes a decision is wrong builds it as decided and says so.
- **Reports** list: worktree and branch, commits, what was done against the plan (deviations), the
  commands run with their results, what could not be run, anything Charles must decide.

## Decisions made in the plan

1. **Task 1 goes alone and may change the plan.** It proves the spec's findings 1 to 3 with tests on
   unchanged upstream code. If a fork event is dropped somewhere after all, the orchestrator widens
   Task 3 before starting wave 2.
2. **`gateway_features` lists all three always-on names from Task 2,** before activities exist on
   the branch, as the unread counts branch did with its capability. Nothing deploys the branch
   before Task 14, which checks every piece is there.
3. **Characterisation tests stay.** Task 1's "this already works" tests are kept as the pins of
   spec §4.1 and §4.4; later tasks extend them.
4. **Activities are three layers, three tasks:** the pure rules (Task 6), the session side (Task 8),
   the presence and guild sides (Tasks 10 and 11). Task 10 and Task 11 share only the wire shape of a
   presence object, fixed by the fixtures Task 6 lands.
5. **The validation call uses upstream's API client** (`api/client.gleam`, as
   `validate_custom_status` does), with a 2,000 ms deadline and no retry.
6. **The store is ETS through `util/table.gleam`,** created at application start, public, so
   session and presence processes read and write it without a server process in between.
7. **The log filter is the only Erlang file** (`fluxer_gateway/src/fluxer_gateway_fork_redact.erl`).
   Everything else is Gleam.
8. **Out of this plan, as follow-up notes in Task 14's report:** `tag` on stage audience users
   (`voice/stage/audience_list.gleam`); activities across gateway nodes; deleting the Erlang patch
   file; the preset banners branch's rebase (spec §9).

## Review focus

The failure modes most likely to reach real users that no single task's tests exercise.

1. **A passive session misses a fork event.** The picker in a large community would go stale.
   Pinned: `passive_session_in_a_large_community_gets_every_fork_event` (Task 3).
2. **READY leaks an internal key or lists a feature the API lacks.** Pinned:
   `ready_never_carries_the_api_feature_keys` and `opt_in_needs_the_api_to_name_it` (Task 2),
   `gateway_and_api_agree_on_the_session_feature_keys` (Task 12).
3. **A Steam app id reaches another user or a log.** Pinned:
   `no_presence_object_carries_steam_app_id` (Tasks 6 and 10),
   `crash_report_loses_every_steam_app_id` (Task 9).
4. **Activities stick or vanish.** A refused activity leaves the old one on display; closing the
   session that set it leaves it showing; going invisible keeps it. Pinned:
   `refused_input_clears`, `closing_the_setting_session_falls_back`, `invisible_hides_activities`
   (Task 10), `member_list_resyncs_on_activity_only_change` (Task 11).
5. **A tag is stuck on or off a member copy.** Pinned:
   `null_tag_takes_it_off_member_copies`, `update_without_the_key_keeps_the_tag`,
   `restricted_profile_shows_no_tag` (Task 5).
6. **An upstream behaviour moves.** Pinned: upstream's suite unchanged (Task 14) and
   `wire_epoch_test` in every task.
7. **A later upstream merge silently removes a hook.** Pinned: `fork/hooks_test` (Task 1 onwards).

## Dependency graph and waves

```text
Task ← depends on            Task ← depends on
 1 ← —                         8 ← 6
 2 ← 1                         9 ← 6
 3 ← 1                        10 ← 5, 8
 4 ← 1                        11 ← 6
 5 ← 1                        12 ← 2, 3, 4, 10, 11
 6 ← 1                        13 ← 1
 7 ← 1                        14 ← 9, 12, 13
```

| Wave | Tasks | What lands |
| --- | --- | --- |
| w1 | 1 | toolchain, baseline, the findings proved, `fork/` and the hook inventory test |
| w2 | 2, 3, 4, 5, 6, 7 | `gateway_features`; passive bypass; identify bit; `tag`; activity rules; guild copy pins |
| w3 | 8, 9, 11, 13 | activities in (session side); redaction; guild presence rows; CI |
| w4 | 10 | activities out (presence side) |
| w5 | 12 | end-to-end scenarios and the API contract |
| w6 | 14 | whole-suite run, sync and deploy notes, the fork PR |

Wave 2's six tasks touch disjoint upstream files (run them three at a time); Task 13 compiles
nothing locally. Only `fork/hooks_test.gleam` is shared, and its
conflicts keep both sides. 14 tasks, 6 waves.

## File structure

New, gateway (`fluxer_gateway/`):
- `src/fluxer_gateway/fork/events.gleam`, `gateway_features.gleam`, `user_tag.gleam`,
  `activities.gleam`, `activities_store.gleam`, `redact.gleam`
- `src/fluxer_gateway_fork_redact.erl`
- `test/fluxer_gateway/fork/*_test.gleam` (one per module, plus `hooks_test.gleam`,
  `baseline_test.gleam`, `scenario_*_test.gleam`)
- `test/fixtures/fork/` (client fixture copies and `SOURCE`)

New, elsewhere:
- `packages/constants/fixtures/gateway_port/{session_answer_features.json,session_request_unread.json,README.md}`
- `fluxer_api/src/api/rpc/tests/GatewayPortContract.test.ts`
- `.forgejo/DEPLOY-gateway-gleam.md`, `.forgejo/k8s-changes-gateway-gleam.patch`

Changed upstream files: the table in spec §7, and `.forgejo/workflows/build-images.yaml`,
`.forgejo/tests/build_images_workflow.test.sh`, `.forgejo/SYNC-NOTES.md`,
`.forgejo/DEPLOY-upstream-2026-12-08.md`.

---

## Task 1: Toolchain, baseline, findings, the hook inventory

**Files:** create `test/fluxer_gateway/fork/baseline_test.gleam`,
`test/fluxer_gateway/fork/hooks_test.gleam`, `test/fixtures/fork/SOURCE` and the event fixtures of
spec §3.4. No source change.

- [ ] Build `fluxer-gateway-toolchain:local` from a Dockerfile in the scratchpad (the gateway
      Dockerfile's build stage through the `COPY --from=rust` lines). Confirm the gateway command of
      the Global constraints; fix it if needed and put the final form in the report.
- [ ] Run upstream's whole suite on the unchanged tree. Record the pass count, wall time and peak
      memory. Report any test that fails before the fork changes anything.
- [ ] Copy the client's event fixtures (`d` objects) into `test/fixtures/fork/` with `SOURCE`.
- [ ] Write `baseline_test.gleam` with upstream's guild and presence harnesses:
  - `fork_guild_events_reach_active_sessions`: each of the five names through the guild dispatch
    entry reaches an active session, JSON-equal to its fixture, with `guild_id`.
  - `a_lowercase_event_name_is_accepted`.
  - `passive_session_in_a_large_community_misses_fork_events_today`: asserts today's behaviour
    (not delivered). Task 3 inverts and renames it.
  - `voice_channel_effect_send_reaches_only_that_users_sessions` through `presence.dispatch`.
  - `ready_leaks_the_api_feature_keys_today`: asserts today's READY carries
    `enabled_gateway_features`. Task 2 inverts and renames it.
- [ ] Write `hooks_test.gleam`: a list of `#(path, text)` and one test that reads each file and
      asserts the text occurs. It starts empty and passing.
- [ ] If any finding of the spec is false, stop and report before committing anything else.
- [ ] Commit: `test(gateway): baseline for the fork port and the hook inventory`.

## Task 2: READY `gateway_features`

**Files:** create `fork/gateway_features.gleam`, `fork/gateway_features_test.gleam`; change
`session/seed.gleam` (one line in `from_api`).

- [ ] Tests first (spec §4.2): `always_on_in_order`; `opt_in_needs_the_api_to_name_it`;
      `unknown_and_duplicate_names_add_nothing`; `disabled_removes_always_on_and_opt_in`;
      `the_gateways_order_whatever_the_apis`; `non_list_values_read_as_empty`;
      `preset_banners_is_the_last_opt_in`; `ready_never_carries_the_api_feature_keys` (through
      `seed.from_api` and `ready.assemble`, bot and user); `ready_matches_every_shared_fixture`
      (the three `ready_gateway_features.json` under `packages/constants/fixtures/`, found by walking
      up from the test's directory, as the eunit `fixtures_dir/0` did).
- [ ] Implement `always_on/0`, `opt_in/0`, `list/2`, `ready_fields/1`. Hook `from_api`.
- [ ] Invert Task 1's `ready_leaks_...` into `ready_carries_gateway_features_and_no_api_keys`.
- [ ] Also run `FLUXER_TEST_ONLY=session/seed_test,session/ready_test`.
- [ ] Commit: `feat(gateway): READY gateway_features on the Gleam gateway`.

## Task 3: The passive bypass for the fork's guild events

**Files:** create `fork/events.gleam`, `fork/events_test.gleam`; change
`guild/sessions/passive.gleam` (`gate/1`, `bypasses/3`).

- [ ] Tests first (spec §4.1): `passes_passive_names_exactly_the_five`;
      `passive_session_in_a_large_community_gets_every_fork_event` (Task 1's test, inverted);
      `a_passive_session_still_misses_an_unlisted_event`; the indexed path
      (`guild/dispatch/indexed.gleam` uses `gate/1`) with more recipients than the broadcast
      threshold (64).
- [ ] Implement and hook. `gate/1` answers `Everyone`, `bypasses/3` answers `True`.
- [ ] Also run `FLUXER_TEST_ONLY=guild/scenario/passive_test,guild/sessions,guild/dispatch`.
- [ ] Commit: `feat(gateway): passive sessions get the soundboard, banner and tag events`.

## Task 4: Identify bit 30

**Files:** change `gateway/identify.gleam`, `core/session.gleam`, `guild/sessions/connect.gleam`,
`session/manager/shard.gleam`; create `fork/unread_counts_test.gleam`. Fix every test helper that
constructs `IdentifyFlags`.

- [ ] Tests first (spec §4.3): `bit_30_sets_unread_counts`; `flags_14_do_not`;
      `flags_14_or_bit_30_set_all_four`; `session_rpc_carries_unread_counts_capable` (scenario, the
      API stub records the request; absent without the bit);
      `read_state_unread_keys_reach_ready_unchanged`.
- [ ] Implement. If a session handoff codec writes `IdentifyFlags` field by field, write nothing
      for the new field and read it as `False` (a moved session is past READY); say so in the report.
- [ ] Confirm `wire_epoch_test` passes (`IdentifyFlags` is not in its list).
- [ ] Also run `FLUXER_TEST_ONLY=gateway/identify_test,session/seed_test,session/manager,session/scenario_start_test`.
- [ ] Commit: `feat(gateway): identify bit 30 reaches the session RPC as unread_counts_capable`.

## Task 5: `tag` on users

**Files:** create `fork/user_tag.gleam`, `fork/user_tag_test.gleam`; change
`core/guild_create.gleam`, `guild/user_data.gleam`, `presence/profile.gleam`.

- [ ] Tests first (spec §4.5; the 21 cases of `guild_tags_features_tests` in the patch, less the
      three that Tasks 2 and 3 own). Named at least: `keeps_a_well_formed_tag`;
      `drops_unknown_keys_and_malformed_tags`; `absent_stays_absent`;
      `null_tag_takes_it_off_member_copies` (by message author and by user update, each followed by
      `GUILD_MEMBER_UPDATE`); `update_without_the_key_keeps_the_tag`;
      `restricted_profile_shows_no_tag` (presence user, READY `users`, member copies);
      `a_tag_change_alone_publishes`; `no_user_others_receive_has_a_null_tag`;
      `dm_recipients_and_relationship_users_keep_the_tag`; fixtures `user_with_tag.json`,
      `member_with_tag.json`.
- [ ] Implement `normalize/1` and the three hooks. `presence/profile.gleam`: `Tag` after `System`
      in `wire_order`; `field_named("tag")` must round-trip (the handoff codec stores fields by name).
- [ ] Also run `FLUXER_TEST_ONLY=presence/,guild/members,core/,session/ready_test,property/presence_model_test`.
- [ ] Commit: `feat(gateway): community tags on partial users and presences`.

## Task 6: Activity rules (pure)

**Files:** create `fork/activities.gleam`, `fork/activities_test.gleam`; copy the client's activity
fixtures of spec §3.4 into `test/fixtures/fork/`.

- [ ] Tests first: port the parsing, merge, visibility and RPC cases of
      `presence_activities_tests.erl` and the two of `game_icons_rpc_fixture_tests.erl` one for one,
      keeping their names. Add `no_presence_object_carries_steam_app_id` over every fixture.
      The process and op 3 cases of that module belong to Tasks 8 and 10.
- [ ] Implement `parse_input`, `parse_validated`, `merge`, `visible`, `request_json`,
      `parse_response`, `type_playing`, `max_entries` (spec §4.6, Rules). Values are canonical JSON
      bytes, so equality is byte equality.
- [ ] Commit: `feat(gateway): presence activity rules for the Gleam gateway`.

## Task 7: Guild copy pins

**Files:** create `fork/guild_copy_test.gleam`. No source change expected.

- [ ] Tests (spec §4.4): `nameplate_flags_survive_load_ready_and_guild_create` (1, 4, 5, 8, 13);
      `guild_update_clearing_nameplate_flags_leaves_0`; `guild_tag_object_survives`;
      `member_cosmetics_pass_through` (`nameplate`, `personal`, `flag`, font keys, `preset`) on
      guild load, `GUILD_MEMBER_UPDATE` and a member list row. Shared fixtures from
      `packages/constants/fixtures/{personal_nameplates,flag_banners,guild_tags}/`.
- [ ] If one fails, fix it in `fork/` with a hook, add the hook to the inventory, and report it as
      a correction to the spec's finding 3.
- [ ] Commit: `test(gateway): the guild copy keeps nameplate_flags, tags and cosmetics`.

## Task 8: Activities in (session side)

**Files:** create `fork/activities_store.gleam`, `fork/activities_store_test.gleam`,
`fork/scenario_activities_in_test.gleam`; change `gateway/codec.gleam`, `session/server.gleam`,
`session/manager/shard.gleam`, and the application start (table creation).

- [ ] Tests first: `op3_keeps_valid_activities`, `op3_without_activities_has_no_key`,
      `op3_null_activities_clear`, `op3_invalid_activities_clear_only_that_field`,
      `op3_drops_client_icon_keeps_app_id` (the patch's op 3 cases, against `codec.presence/1` and
      the store); `changed_input_calls_validation_once` (the stub sees
      `validate_activities_request.json`); `identical_input_calls_no_validation`;
      `changed_app_id_is_a_changed_input`; `validation_error_stores_none_and_is_remembered`;
      `empty_list_needs_no_rpc`; `identify_with_activities_is_validated_before_ready`;
      `validation_respects_the_deadline` (a stub that never answers: the session continues after
      2 s with none).
- [ ] Implement the store (`put`, `get`, `forget`, rows per spec §4.6) and
      `fork_activities.op3/3`; hook `codec.presence/1`, `apply_presence` (before
      `presence_link.push_update`) and `fetch_seed` (after `seed.from_api` succeeds).
- [ ] Also run `FLUXER_TEST_ONLY=gateway/codec,gateway/protocol_test,session/scenario_start_test,session/scenario_resume_test`.
- [ ] Commit: `feat(gateway): sessions validate and store their activities`.

## Task 9: Redaction

**Files:** create `fork/redact.gleam`, `src/fluxer_gateway_fork_redact.erl`,
`fork/redact_test.gleam`; change `app/application.gleam` (install).

- [ ] Tests first (the six of `presence_crash_report_filter_tests.erl` and
      `format_status_redacts_activities`): `crash_report_loses_every_steam_app_id` (a real process
      crashed with an op 3 frame in its mailbox, a capturing handler);
      `terminate_report_loses_the_last_message_app_id`; `a_raw_frame_binary_is_blanked`;
      `other_events_pass_unchanged`; `filter_never_throws`; `install_is_idempotent`;
      `installed_filter_redacts_what_handlers_receive`.
- [ ] Implement (spec §4.7). The filter id is `presence_crash_report_redaction`, as before.
- [ ] Check what upstream's own logging prints for a session or presence crash (an actor's exit
      reason can embed its state); extend the filter's report kinds to cover what is found, and list
      them in the report.
- [ ] Commit: `feat(gateway): keep Steam app ids out of crash reports`.

## Task 10: Activities out (presence side)

**Files:** change `presence/state.gleam` (`publish`, `removed`, `user_update`),
`presence/payload.gleam`, `presence/event.gleam`, `session/guilds.gleam`; extend
`fork/activities.gleam` and the store (`shown`); create `fork/scenario_activities_out_test.gleam`.
Add a small accessor to `presence/sessions.gleam` only if no existing one lists session ids with
their statuses.

- [ ] Tests first: `payload_carries_activities`; `payload_without_activities_has_empty_list`;
      `forced_offline_has_empty_list`; `invisible_hides_activities`;
      `restricted_profile_hides_activities` (also when the restriction arrives by `USER_UPDATE`);
      `latest_set_session_wins`; `closing_the_setting_session_falls_back`;
      `refused_input_clears`; `an_activity_only_change_publishes_once`;
      `unchanged_activities_do_not_publish`; `ready_presences_and_friends_carry_activities`;
      `rows_of_gone_sessions_are_pruned`; `no_presence_object_carries_steam_app_id`. Compare with the
      client fixtures `presence_update_activity*.json` as JSON.
- [ ] Implement (spec §4.6, Out). Confirm first that `custom_status_key` is only compared, never
      parsed (handoff codec, `presence/digest.gleam`, `session/presence_view.gleam`); if it is
      parsed anywhere, stop and report.
- [ ] Run upstream's presence suite whole: `FLUXER_TEST_ONLY=presence/,property/presence_model_test,session/presence_view_test,session/scenario_ready_presence_test`.
      Upstream tests that assert an exact presence wire now see `"activities":[]`: update the
      expected strings only, list each one in the report.
- [ ] Commit: `feat(gateway): presences carry validated activities`.

## Task 11: Guild presence rows and member lists

**Files:** change `guild/presence/row.gleam`; create `fork/guild_activities_test.gleam`.

- [ ] Tests first: `guild_presence_update_carries_activities`;
      `member_list_row_carries_activities` (against `member_list_update_activities.json`);
      `member_list_resyncs_on_activity_only_change` (the patch's
      `member_list_resyncs_on_activity_change`); `offline_or_restricted_rows_have_none`;
      `presence_update_bulk_carries_activities`; `reconcile_notices_an_activity_mismatch`;
      `a_row_turned_back_into_a_presence_keeps_its_activities`.
- [ ] Implement: `Row.activities` and `Display.activities`, read from the presence's wire; in
      `list_relevant_change`, `same`, `fields/1`. Find where `to_presence/2` is used and make the
      round trip keep activities (spec §10, risk 3).
- [ ] Also run `FLUXER_TEST_ONLY=guild/presence,member_list,guild/scenario/member_list_move_test,property/guild_model_test`.
- [ ] Commit: `feat(gateway): guild presences and member lists carry activities`.

## Task 12: End to end, and the API contract

**Files:** create `packages/constants/fixtures/gateway_port/*`,
`fluxer_api/src/api/rpc/tests/GatewayPortContract.test.ts` (or beside the existing RPC tests, where
the harness lives), `fork/scenario_end_to_end_test.gleam`.

- [ ] API side, in the in-memory harness: `gateway_and_api_agree_on_the_session_feature_keys`
      (a session answer's `enabled_gateway_features` and `disabled_gateway_features` equal the
      fixture, for a default user and for one with a feature limit at 0);
      `session_request_with_unread_counts_capable_is_accepted`. Run
      `pnpm --filter fluxer_api exec vitest run <file>` and `pnpm --filter fluxer_api run typecheck`.
- [ ] Gateway side, one websocket client against the stubbed API fed with the same files:
      identify with `14 | (1 << 30)` and a Steam activity; assert the session request, READY
      (`gateway_features` equal to the expected eight, no API keys, read state keys intact), the
      five guild events to a passive session, `VOICE_CHANNEL_EFFECT_SEND`, a second user's view of
      the first one's presence (icon and cover, no app id, `tag` present), then op 3 with no
      activity.
- [ ] Read in the client (`git show origin/settings:...`, read-only) whether Flaxative puts its
      activities in Identify on every reconnect; report the answer for the deploy notes.
- [ ] Commit: `test(gateway): the fork's features end to end against the API contract`.

## Task 13: CI

**Files:** change `.forgejo/workflows/build-images.yaml`,
`.forgejo/tests/build_images_workflow.test.sh`.

- [ ] Read upstream's new `fluxer_gateway/Dockerfile` against the workflow's `gateway` case
      (context, build args `BUILD_VERSION`, `SOURCE_SHA`, `SOURCE_DATE`, cache pruning). Fix what no
      longer fits.
- [ ] Add a step before the gateway image build: build the Dockerfile's `build` stage and run
      `FLUXER_TEST_ONLY=fork/,docs/wire_epoch scripts/gleam.sh test` in it with `test/` mounted or
      copied. The image build fails when the step fails.
- [ ] Extend `build_images_workflow.test.sh` to assert the step exists; run it.
- [ ] Do not dispatch the workflow. The orchestrator runs it once on `gateway-gleam-port` (a
      `workflow_dispatch` on a non-`main` branch pushes the immutable tag only) before Task 14.
- [ ] Commit: `ci(forgejo): test the fork's gateway code before building its image`.

## Task 14: Whole suite, documents, the fork PR

**Files:** create `.forgejo/DEPLOY-gateway-gleam.md`, `.forgejo/k8s-changes-gateway-gleam.patch`;
change `.forgejo/SYNC-NOTES.md`, `.forgejo/DEPLOY-upstream-2026-12-08.md`, the spec (an "As built"
section), `fluxer_docs` gateway pages only where they name Erlang modules.

- [ ] Run the whole gateway suite and upstream's bouncer tests on `gateway-gleam-port`. Compare the
      pass count with Task 1's baseline: every upstream test still there and passing.
- [ ] Map every hunk of the patch to a Gleam hook, a test, or "not needed, because" in a table in
      the spec's "As built" section. No hunk unaccounted for.
- [ ] `SYNC-NOTES.md`: replace "The gateway is not merged (blocker)" with the port's summary;
      rewrite each feature's gateway bullets to name the Gleam hooks; add the upstream-sync rules of
      spec §7.
- [ ] `DEPLOY-gateway-gleam.md`: the order, configuration, single replica, checks and rollback of
      spec §8. The manifest patch is derived from `config/settings.gleam`, the Dockerfile, the
      entrypoint and upstream's Helm chart and env reference, and says at its top that it was not
      checked against the live manifests. `DEPLOY-upstream-2026-12-08.md`: the gateway now deploys
      with the rest; `scripts/pin-images.sh "$TAG"` is safe again.
- [ ] The orchestrator opens the fork PR `gateway-gleam-port` -> `sync-upstream-2026-12-08` on
      `git.forked.io` with the report. **Not merged, not deployed.**
- [ ] Report the follow-ups of Decision 8.
- [ ] Commit: `docs(forgejo): the gateway port's sync and deploy notes`.

## Deploy and rollback

Charles's, after he merges the PR and the sync branch: `.forgejo/DEPLOY-gateway-gleam.md` (Task 14),
summarised in spec §8. One rollout of all fork images from the same `main` commit; gateway at one
replica, cluster off, strategy Recreate; rollback is every image and manifest back to the pre-sync
set together.
