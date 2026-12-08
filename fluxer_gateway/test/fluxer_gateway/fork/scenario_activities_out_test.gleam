// SPDX-License-Identifier: AGPL-3.0-or-later

// Presence activities out, the presence side (spec §4.6, Out): when a
// presence publishes, it merges the activities its sessions set (the side
// table rows Task 8 writes), keeps what a viewer may see, and puts them on
// every presence object it sends, `[]` when none. A change of activities
// alone publishes. A session's row lives as long as its session process on
// this node, however many publishes happen before the presence lists it.
//
// Most cases drive `presence/state` directly, as upstream's state tests do;
// the READY, friend and guild join cases run real processes. Presence objects
// are compared with the client fixtures `presence_update_activity*.json` as
// JSON.

import fluxer_gateway/core/guild
import fluxer_gateway/core/id
import fluxer_gateway/core/json_tree.{type JsonTree}
import fluxer_gateway/core/presence.{type Status, Idle, Invisible, Online}
import fluxer_gateway/core/raw_json
import fluxer_gateway/core/session.{type SessionRef, SessionRef}
import fluxer_gateway/fork/activities.{type Activities}
import fluxer_gateway/fork/activities_identify
import fluxer_gateway/fork/activities_out
import fluxer_gateway/fork/activities_store.{Entry}
import fluxer_gateway/nif
import fluxer_gateway/presence/client
import fluxer_gateway/presence/custom_status
import fluxer_gateway/presence/dispatch_id
import fluxer_gateway/presence/event.{type PresenceEvent}
import fluxer_gateway/presence/id_set
import fluxer_gateway/presence/payload
import fluxer_gateway/presence/profile
import fluxer_gateway/presence/protocol
import fluxer_gateway/presence/push_buffer
import fluxer_gateway/presence/state.{type Effect, type State}
import fluxer_gateway/presence/version
import fluxer_gateway/session/manager/registry
import fluxer_gateway/session/seed
import gleam/bit_array
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/process
import gleam/int
import gleam/json
import gleam/list
import gleam/option.{None, Some}
import gleam/result
import gleam/string
import support/presence_scenario as scn
import support/session_fake_guild as fake_guild
import support/session_harness.{Frame} as h

const fork_fixtures = "test/fixtures/fork/"

const game_icons_fixtures = "../packages/constants/fixtures/game_icons/"

const empty = "[]"

pub fn payload_carries_activities_test() {
  let user = new_user()
  let ref = session_ref(user)
  let quest = fixture_activities("presence_update_activity_icon.json")
  put(user, ref, quest)
  let #(_, effects) = connect(start(user, False, False), ref, 10, Online)
  let assert [outgoing] = fanouts(effects)
  assert shown(outgoing) == activities.to_bits(quest)
  // The whole object is the client fixture's, but for the user (the fixture's
  // is a full user) and the guild id (a guild adds it).
  assert canonical(without(wire_tree(outgoing), "user"))
    == canonical(
      fixture_tree("presence_update_activity_icon.json")
      |> without("user")
      |> without("guild_id"),
    )
}

pub fn payload_carries_the_icon_and_cover_test() {
  let user = new_user()
  let ref = session_ref(user)
  let quest = fixture_activities("presence_update_activity_icon_cover.json")
  put(user, ref, quest)
  let #(_, effects) = connect(start(user, False, False), ref, 10, Online)
  let assert [outgoing] = fanouts(effects)
  assert canonical(without(wire_tree(outgoing), "user"))
    == canonical(
      fixture_tree("presence_update_activity_icon_cover.json")
      |> without("user")
      |> without("guild_id"),
    )
}

pub fn payload_without_activities_has_empty_list_test() {
  let user = new_user()
  let ref = session_ref(user)
  let #(_, effects) = connect(start(user, False, False), ref, 10, Online)
  let assert [outgoing] = fanouts(effects)
  assert shown(outgoing) == <<empty:utf8>>
}

pub fn forced_offline_has_empty_list_test() {
  let wire = payload.forced_offline_wire(new_user())
  assert field_bits(wire, "activities") == Ok(<<empty:utf8>>)
  assert field_bits(wire, "status") == Ok(<<"\"offline\"":utf8>>)
  // The last session leaving publishes offline, with none.
  let user = new_user()
  let ref = session_ref(user)
  put(user, ref, fixture_activities("presence_update_activity.json"))
  let #(machine, _) = connect(start(user, False, False), ref, 10, Online)
  let #(_, effects) =
    state.handle(machine, protocol.SessionDown(10, protocol.Closed), 3000)
  let assert [outgoing] = fanouts(effects)
  assert shown(outgoing) == <<empty:utf8>>
}

pub fn invisible_hides_activities_test() {
  let quest = fixture_activities("presence_update_activity.json")
  // A session that shows invisible contributes none.
  let user = new_user()
  let ref = session_ref(user)
  put(user, ref, quest)
  let #(_, effects) = connect(start(user, False, False), ref, 10, Invisible)
  list.each(fanouts(effects), fn(outgoing) {
    assert shown(outgoing) == <<empty:utf8>>
  })
  // A user who goes invisible in the settings shows none from then on.
  let user = new_user()
  let ref = session_ref(user)
  put(user, ref, quest)
  let #(machine, effects) = connect(start(user, False, False), ref, 10, Online)
  let assert [first] = fanouts(effects)
  assert shown(first) == activities.to_bits(quest)
  let #(machine, effects) =
    state.handle(machine, settings_update(Some(True)), 3000)
  let assert [hidden] = fanouts(effects)
  assert shown(hidden) == <<empty:utf8>>
  // Nothing they set while invisible shows either.
  put(user, ref, fixture_activities("presence_update_activity_icon.json"))
  let #(_, effects) = update(machine, ref, Online)
  list.each(fanouts(effects), fn(outgoing) {
    assert shown(outgoing) == <<empty:utf8>>
  })
}

pub fn restricted_profile_hides_activities_test() {
  let quest = fixture_activities("presence_update_activity.json")
  let user = new_user()
  let ref = session_ref(user)
  put(user, ref, quest)
  let #(_, effects) = connect(start(user, True, False), ref, 10, Online)
  let assert [outgoing] = fanouts(effects)
  assert shown(outgoing) == <<empty:utf8>>
}

pub fn restricted_profile_by_user_update_hides_activities_test() {
  let quest = fixture_activities("presence_update_activity.json")
  let user = new_user()
  let ref = session_ref(user)
  put(user, ref, quest)
  let #(machine, effects) = connect(start(user, False, False), ref, 10, Online)
  let assert [first] = fanouts(effects)
  assert shown(first) == activities.to_bits(quest)
  // The restriction arrives with a rename: no event sent from then on, the
  // user update included, carries the activities.
  let #(machine, effects) =
    state.handle(machine, user_update(profile_of(user, True, "renamed")), 3000)
  let sent = fanouts(effects)
  assert sent != []
  list.each(sent, fn(outgoing) {
    assert shown(outgoing) == <<empty:utf8>>
  })
  // Lifting the restriction shows them again.
  let #(_, effects) =
    state.handle(machine, user_update(profile_of(user, False, "renamed")), 4000)
  let assert Ok(last) = list.last(fanouts(effects))
  assert shown(last) == activities.to_bits(quest)
}

pub fn latest_set_session_wins_test() {
  let user = new_user()
  let a = session_ref(user)
  let b = session_ref(user)
  let quest = fixture_activities("presence_update_activity.json")
  let other = named("Other Game")
  put(user, a, quest)
  put(user, b, other)
  let machine = start(user, False, False)
  let #(machine, _) = connect(machine, a, 10, Online)
  let #(machine, effects) = connect(machine, b, 11, Idle)
  let assert Ok(last) = list.last(fanouts(effects))
  assert shown(last) == activities.to_bits(other)
  // `a` sets its activities again: now it is the latest.
  put(user, a, quest)
  let #(_, effects) = update(machine, a, Online)
  let assert [changed] = fanouts(effects)
  assert shown(changed) == activities.to_bits(quest)
}

pub fn closing_the_setting_session_falls_back_test() {
  let user = new_user()
  let a = session_ref(user)
  let b = session_ref(user)
  let quest = fixture_activities("presence_update_activity.json")
  let other = named("Other Game")
  put(user, a, quest)
  put(user, b, other)
  let machine = start(user, False, False)
  let #(machine, _) = connect(machine, a, 10, Online)
  let #(machine, _) = connect(machine, b, 11, Online)
  let #(_, effects) =
    state.handle(machine, protocol.SessionDown(11, protocol.Closed), 3000)
  let assert [fallback] = fanouts(effects)
  assert shown(fallback) == activities.to_bits(quest)
  // The row of the session that left is forgotten; the other stays.
  assert activities_store.get(user_id(user), b.id) == Error(Nil)
  assert result.is_ok(activities_store.get(user_id(user), a.id))
}

pub fn refused_input_clears_test() {
  let user = new_user()
  let ref = session_ref(user)
  let quest = fixture_activities("presence_update_activity.json")
  put(user, ref, quest)
  let #(machine, _) = connect(start(user, False, False), ref, 10, Online)
  // The API refused the session's next input: its row holds none (Task 8),
  // and the older activities do not stay on display.
  activities_store.put(
    user_id(user),
    ref.id,
    Entry(
      input: named("Refused"),
      validated: activities.none(),
      seq: activities_store.next_seq(),
    ),
  )
  let #(_, effects) = update(machine, ref, Online)
  let assert [cleared] = fanouts(effects)
  assert shown(cleared) == <<empty:utf8>>
}

pub fn an_activity_only_change_publishes_once_test() {
  let user = new_user()
  let ref = session_ref(user)
  put(user, ref, fixture_activities("presence_update_activity.json"))
  let #(machine, _) = connect(start(user, False, False), ref, 10, Online)
  let icon = fixture_activities("presence_update_activity_icon.json")
  put(user, ref, icon)
  let #(machine, effects) = update(machine, ref, Online)
  let assert [changed] = fanouts(effects)
  assert shown(changed) == activities.to_bits(icon)
  let #(_, effects) = update(machine, ref, Online)
  assert fanouts(effects) == []
}

pub fn unchanged_activities_do_not_publish_test() {
  let user = new_user()
  let ref = session_ref(user)
  let quest = fixture_activities("presence_update_activity.json")
  put(user, ref, quest)
  let #(machine, _) = connect(start(user, False, False), ref, 10, Online)
  let #(machine, effects) = update(machine, ref, Online)
  assert fanouts(effects) == []
  // Set again, the same activities are not a change.
  put(user, ref, quest)
  let #(_, effects) = update(machine, ref, Online)
  assert fanouts(effects) == []
}

pub fn rows_of_gone_sessions_are_pruned_test() {
  // A row lives as long as its session process: a real session's row (set at
  // Identify) goes when the session closes, and when it is killed.
  let user = h.unique_user()
  use <- h.with_api(validating_api(user))
  let closed = identified_session(user, "tok-act-closed")
  let killed = identified_session(user, "tok-act-killed")
  assert result.is_ok(activities_store.get(user_id(user), closed.id))
  assert result.is_ok(activities_store.get(user_id(user), killed.id))
  h.terminate(closed)
  assert h.wait_until(
    fn() { activities_store.get(user_id(user), closed.id) == Error(Nil) },
    3000,
  )
  assert result.is_ok(activities_store.get(user_id(user), killed.id))
  let pid = h.session_pid(killed)
  process.kill(pid)
  assert h.wait_until(
    fn() { activities_store.get(user_id(user), killed.id) == Error(Nil) },
    3000,
  )
}

pub fn unlisted_rows_outlive_any_number_of_publishes_test() {
  let user = new_user()
  let ref = session_ref(user)
  let quest = fixture_activities("presence_update_activity.json")
  put(user, ref, quest)
  // A session between Identify and its connect, or one slow to reconnect
  // after its presence restarted: the presence does not list it, and its row
  // stays whatever happens meanwhile.
  let arriving = session_ref(user)
  put(user, arriving, named("Arriving"))
  let #(machine, _) = connect(start(user, False, False), ref, 10, Online)
  let machine =
    list.fold(
      [#(Idle, "One"), #(Online, "Two"), #(Idle, "Three"), #(Online, "Four")],
      machine,
      fn(machine, step) {
        put(user, ref, named(step.1))
        update(machine, ref, step.0).0
      },
    )
  assert result.is_ok(activities_store.get(user_id(user), arriving.id))
  // Once it connects, it shows (it set its activities before the others'
  // latest change, so the other one's still wins until it changes again).
  let #(machine, _) = connect(machine, arriving, 11, Online)
  put(user, arriving, named("Arrived"))
  let #(_, effects) = update(machine, arriving, Online)
  let assert [shown_now] = fanouts(effects)
  assert shown(shown_now) == activities.to_bits(named("Arrived"))
}

pub fn a_session_still_running_keeps_its_row_test() {
  // A session that leaves this presence process but still runs on the node
  // (it dropped one link and keeps another) keeps its row; once it no longer
  // runs, the presence forgets it.
  registry.create_tables()
  let user = new_user()
  let ref = session_ref(user)
  let other = session_ref(user)
  put(user, ref, fixture_activities("presence_update_activity.json"))
  put(user, other, named("Other"))
  registry.insert(other)
  let machine = start(user, False, False)
  let #(machine, _) = connect(machine, ref, 10, Online)
  let #(machine, _) = connect(machine, other, 11, Online)
  let #(machine, _) =
    state.handle(machine, protocol.SessionDown(11, protocol.Closed), 3000)
  assert result.is_ok(activities_store.get(user_id(user), other.id))
  registry.remove(other)
  let #(machine, _) = connect(machine, other, 12, Online)
  let #(_, _) =
    state.handle(machine, protocol.SessionDown(12, protocol.Closed), 4000)
  assert activities_store.get(user_id(user), other.id) == Error(Nil)
  assert result.is_ok(activities_store.get(user_id(user), ref.id))
}

pub fn an_identify_whose_session_never_started_leaves_no_row_test() {
  registry.create_tables()
  let user = h.unique_user()
  let found = seed_of(user)
  let quest = fixture_activities("presence_update_activity.json")
  put_id(user, found.id, quest)
  // A session that started keeps its row.
  let running =
    SessionRef(id: found.id, user: user_id(user), inbox: process.new_subject())
  registry.insert(running)
  activities_identify.unless_started(Ok(found))
  assert result.is_ok(activities_store.get(user_id(user), found.id))
  // One that did not (its launch failed, or its socket closed meanwhile)
  // does not.
  registry.remove(running)
  activities_identify.unless_started(Ok(found))
  assert activities_store.get(user_id(user), found.id) == Error(Nil)
  activities_identify.unless_started(Error(Nil))
}

pub fn presence_restart_keeps_every_live_sessions_activities_test() {
  let user = h.unique_user()
  let guild = h.unique_user()
  let observer = scn.observe(guild, [user])
  let a = scn.fake_session(user, int.random(1_000_000_000))
  let b = scn.fake_session(user, int.random(1_000_000_000))
  let c = scn.fake_session(user, int.random(1_000_000_000))
  let first = named("First")
  let second = named("Second")
  let third = fixture_activities("presence_update_activity.json")
  put_id(user, a.ref.id, first)
  put_id(user, b.ref.id, second)
  put_id(user, c.ref.id, third)
  let _ = scn.connect(a, Online, [])
  let _ = scn.connect(b, Online, [])
  let _ = scn.connect(c, Online, [])
  scn.sync(user)
  let assert Some(seen) = last_presence(observer, user, None)
  assert field_bits(raw_json.to_bits(presence.wire(seen)), "activities")
    == Ok(activities.to_bits(third))
  // The presence is killed: the shown row it leaves is stale, and goes.
  let assert Ok(pid) = scn.presence_pid(user)
  process.kill(pid)
  assert scn.wait_down(pid, 3000)
  assert h.wait_until(
    fn() { activities_store.get_shown(user_id(user)) == Error(Nil) },
    3000,
  )
  // The sessions reconnect one by one, with publishes in between (each
  // reconnect, and changes of the reconnected ones).
  let a_link = scn.connect(a, Online, [])
  client.session_update(a_link, Idle, False, False, None)
  client.session_update(a_link, Online, False, False, None)
  scn.sync(user)
  let b_link = scn.connect(b, Online, [])
  client.session_update(b_link, Idle, False, False, None)
  client.session_update(a_link, Idle, False, False, None)
  scn.sync(user)
  let c_link = scn.connect(c, Online, [])
  scn.sync(user)
  // Every live session kept its row, and the latest set shows again.
  assert result.is_ok(activities_store.get(user_id(user), a.ref.id))
  assert result.is_ok(activities_store.get(user_id(user), b.ref.id))
  assert result.is_ok(activities_store.get(user_id(user), c.ref.id))
  let assert Some(seen) = last_presence(observer, user, None)
  assert field_bits(raw_json.to_bits(presence.wire(seen)), "activities")
    == Ok(activities.to_bits(third))
  // The one that set it leaves: the next latest shows.
  client.session_disconnect(c_link)
  let assert Some(seen) = last_presence(observer, user, None)
  assert field_bits(raw_json.to_bits(presence.wire(seen)), "activities")
    == Ok(activities.to_bits(second))
  scn.stop_observing(guild)
  client.session_disconnect(b_link)
  client.session_disconnect(a_link)
}

pub fn a_stale_shown_row_shows_none_test() {
  // A shown row whose presence process is gone (it stopped with sessions
  // listed) is ignored: a guild join presence carries none.
  let user = new_user()
  let dead = process.spawn_unlinked(fn() { Nil })
  assert scn.wait_down(dead, 1000)
  activities_store.put_shown(
    user_id(user),
    activities_store.Shown(
      activities: fixture_activities("presence_update_activity.json"),
      owner: dead,
    ),
  )
  let #(_, value) = activities_out.session_field(user_id(user))
  assert json.to_string(value) == empty
  // The presence manager deletes it only when that process wrote it.
  activities_out.presence_ended(user, process.self())
  assert result.is_ok(activities_store.get_shown(user_id(user)))
  activities_out.presence_ended(user, dead)
  assert activities_store.get_shown(user_id(user)) == Error(Nil)
}

pub fn no_presence_object_carries_steam_app_id_test() {
  let user = new_user()
  let ref = session_ref(user)
  // Even a row that wrongly holds the client's input (with its app id) as
  // validated shows no app id.
  let assert Ok(with_app_id) =
    activities.parse_input(
      request_fixture()
      |> json_tree.field("activities")
      |> result.unwrap(empty_array()),
    )
  assert string.contains(
    bits_text(activities.to_bits(with_app_id)),
    "steam_app_id",
  )
  activities_store.put(
    user_id(user),
    ref.id,
    Entry(
      input: with_app_id,
      validated: with_app_id,
      seq: activities_store.next_seq(),
    ),
  )
  let #(machine, effects) = connect(start(user, False, False), ref, 10, Online)
  let #(machine, renamed) =
    state.handle(machine, user_update(profile_of(user, False, "again")), 3000)
  let #(_, closed) =
    state.handle(machine, protocol.SessionDown(10, protocol.Closed), 4000)
  let sent = list.flatten([fanouts(effects), fanouts(renamed), fanouts(closed)])
  assert list.length(sent) == 3
  list.each(sent, fn(outgoing) {
    assert !string.contains(bits_text(outgoing.wire), "steam_app_id")
  })
  let assert [first, ..] = sent
  assert shown(first) == canonical_bits(<<"[{\"type\":0,\"name\":\"Hades\"}]">>)
  assert !string.contains(
    bits_text(payload.forced_offline_wire(user)),
    "steam_app_id",
  )
}

pub fn ready_presences_and_friends_carry_activities_test() {
  let me = h.unique_user()
  let friend = h.unique_user()
  let fake = scn.fake_session(friend, int.random(1_000_000_000))
  let quest = fixture_activities("presence_update_activity_icon.json")
  activities_store.put(
    fake.ref.user,
    fake.ref.id,
    Entry(input: quest, validated: quest, seq: activities_store.next_seq()),
  )
  let link = scn.connect(fake, Online, [me])
  scn.sync(friend)
  use <- h.with_api(
    h.session_api(
      h.session_data_with(me, False, [], [
        #("relationships", json.preprocessed_array([friend_row(friend)])),
      ]),
    ),
  )
  let socket = h.fake_socket()
  let assert Ok(ref) = h.start_session(h.identify("tok-act-out"), socket)
  let assert Ok(Frame(_, "READY", ready)) = h.await_event(socket, "READY", 8000)
  assert ready_activities(ready, friend) == Ok(activities.to_bits(quest))
  // A friend's later change of activities alone reaches the session.
  let other = fixture_activities("presence_update_activity_icon_cover.json")
  activities_store.put(
    fake.ref.user,
    fake.ref.id,
    Entry(input: other, validated: other, seq: activities_store.next_seq()),
  )
  client.session_update(link, Online, False, False, None)
  let assert Ok(Frame(_, "PRESENCE_UPDATE", update)) =
    h.await_event(socket, "PRESENCE_UPDATE", 3000)
  assert canonical(json_tree.from_term(update) |> field("activities"))
    == activities.to_bits(other)
  h.terminate(ref)
  client.session_disconnect(link)
}

pub fn a_guild_observer_gets_the_activities_test() {
  let friend = h.unique_user()
  let fake = scn.fake_session(friend, int.random(1_000_000_000))
  let link = scn.connect(fake, Online, [])
  scn.sync(friend)
  let guild = h.unique_user()
  let observer = scn.observe(guild, [friend])
  let quest = fixture_activities("presence_update_activity.json")
  activities_store.put(
    fake.ref.user,
    fake.ref.id,
    Entry(input: quest, validated: quest, seq: activities_store.next_seq()),
  )
  client.session_update(link, Online, False, False, None)
  let found = last_presence(observer, friend, None)
  let assert Some(seen) = found
  assert field_bits(raw_json.to_bits(presence.wire(seen)), "activities")
    == Ok(activities.to_bits(quest))
  scn.stop_observing(guild)
  client.session_disconnect(link)
}

pub fn guild_join_presence_carries_activities_test() {
  let calls = process.new_subject()
  let user = h.unique_user()
  use <- h.with_api(fn(called, request) {
    case called {
      "session" -> h.ok_data(h.session_data(user, False, []))
      "validate_activities" -> {
        process.send(calls, request)
        answer_with_fixture()
      }
      _ -> h.ok_data(json.object([]))
    }
  })
  let presence_frame =
    json_tree.Object([
      #("status", json_tree.String("online")),
      #("activities", request_activities()),
    ])
  let socket = h.fake_socket()
  let assert Ok(ref) =
    h.start_session(
      session.Identify(
        ..h.identify("tok-act-join"),
        presence: Some(term(presence_frame)),
      ),
      socket,
    )
  let assert Ok(Frame(_, "READY", _)) = h.await_event(socket, "READY", 8000)
  scn.sync(user)
  let guild = h.unique_user()
  let fake = fake_guild.start(guild, fake_guild.Accept)
  h.control(ref, scn.guild_join(guild))
  let assert Ok(join) = fake_guild.joins(fake, 3000)
  assert field_bits(
      raw_json.to_bits(presence.wire(join.presence)),
      "activities",
    )
    == Ok(activities.to_bits(response_activities()))
  h.terminate(ref)
  fake_guild.crash(fake)
}

// Helpers

fn new_user() -> Int {
  100_000_000_000_000_000 + int.random(800_000_000_000_000_000)
}

fn user_id(user: Int) -> id.UserId {
  let assert Ok(found) = id.user_id(user)
  found
}

fn session_ref(user: Int) -> SessionRef {
  SessionRef(
    id: session.new_session_id(),
    user: user_id(user),
    inbox: process.new_subject(),
  )
}

fn profile_of(user: Int, restricted: Bool, name: String) -> profile.Profile {
  profile.new(
    fields: [
      #(profile.Id, <<int.to_string(user):utf8>>),
      #(profile.Username, <<"\"":utf8, name:utf8, "\"":utf8>>),
    ],
    restricted:,
    bot: False,
  )
}

fn start(user: Int, restricted: Bool, invisible: Bool) -> State(Int) {
  let #(machine, _) =
    state.init(
      protocol.StartRequest(
        user:,
        profile: profile_of(user, restricted, "ada"),
        custom_status: None,
        settings_invisible: invisible,
        guilds: id_set.empty(),
        targets: id_set.empty(),
        push_limits: push_buffer.default_limits(),
        carried: None,
      ),
      version.new_epoch(),
      [],
      0,
    )
  machine
}

fn connect(
  machine: State(Int),
  ref: SessionRef,
  monitor: Int,
  status: Status,
) -> #(State(Int), List(Effect(Int))) {
  state.handle(
    machine,
    protocol.Connect(
      protocol.ConnectRequest(
        session: ref,
        status:,
        afk: False,
        mobile: False,
        guilds: id_set.empty(),
        targets: id_set.empty(),
        monitor:,
      ),
      process.new_subject(),
    ),
    1000,
  )
}

fn update(
  machine: State(Int),
  ref: SessionRef,
  status: Status,
) -> #(State(Int), List(Effect(Int))) {
  state.handle(
    machine,
    protocol.Update(
      session: ref.id,
      status:,
      afk: False,
      mobile: False,
      custom_status: custom_status.OpAbsent,
    ),
    2000,
  )
}

fn user_update(updated: profile.Profile) -> protocol.Input(Int) {
  protocol.UserDispatch(
    id: dispatch_id.mint(),
    event: "USER_UPDATE",
    data: raw_json.wrap(<<"{}":utf8>>),
    parsed: protocol.UserUpdate(updated),
  )
}

fn settings_update(invisible: option.Option(Bool)) -> protocol.Input(Int) {
  protocol.UserDispatch(
    id: dispatch_id.mint(),
    event: "USER_SETTINGS_UPDATE",
    data: raw_json.wrap(<<"{}":utf8>>),
    parsed: protocol.UserSettingsUpdate(custom_status.SettingsAbsent, invisible),
  )
}

fn fanouts(effects: List(Effect(Int))) -> List(PresenceEvent) {
  list.filter_map(effects, fn(effect) {
    case effect {
      state.Fanout(outgoing) -> Ok(outgoing)
      _ -> Error(Nil)
    }
  })
}

// A session's row, as Task 8 writes it once the API validated `validated`.
fn put(user: Int, ref: SessionRef, validated: Activities) -> Nil {
  activities_store.put(
    user_id(user),
    ref.id,
    Entry(input: validated, validated:, seq: activities_store.next_seq()),
  )
}

// A session's row, written directly by session id.
fn put_id(
  user: Int,
  session_id: session.SessionId,
  validated: Activities,
) -> Nil {
  activities_store.put(
    user_id(user),
    session_id,
    Entry(input: validated, validated:, seq: activities_store.next_seq()),
  )
}

fn seed_of(user: Int) -> seed.Seed {
  let assert Ok(Nil) = nif.load()
  let answer =
    json.object([
      #("user", h.user_json(user, False)),
      #("read_states", json.preprocessed_array([])),
    ])
    |> json.to_string
  let assert Ok(found) =
    seed.from_api(session.new_session_id(), h.identify("tok-act-seed"), 1, <<
      answer:utf8,
    >>)
  found
}

// An API that starts sessions of `user` and validates activities with the
// game icons fixture.
fn validating_api(user: Int) -> h.Responder {
  fn(called, _request) {
    case called {
      "session" -> h.ok_data(h.session_data(user, False, []))
      "validate_activities" -> answer_with_fixture()
      _ -> h.ok_data(json.object([]))
    }
  }
}

// A real session whose Identify set activities, once READY.
fn identified_session(user: Int, token: String) -> SessionRef {
  let presence_frame =
    json_tree.Object([
      #("status", json_tree.String("online")),
      #("activities", request_activities()),
    ])
  let socket = h.fake_socket()
  let assert Ok(ref) =
    h.start_session(
      session.Identify(
        ..h.identify(token),
        presence: Some(term(presence_frame)),
      ),
      socket,
    )
  let assert Ok(Frame(_, "READY", _)) = h.await_event(socket, "READY", 8000)
  let assert True = ref.user == user_id(user)
  ref
}

fn named(name: String) -> Activities {
  let assert Ok(found) =
    activities.parse_validated(
      json_tree.Array([
        json_tree.Object([
          #("type", json_tree.Int(0)),
          #("name", json_tree.String(name)),
        ]),
      ]),
    )
  found
}

// The canonical bytes of the `activities` of a published presence object.
fn shown(outgoing: PresenceEvent) -> BitArray {
  let assert Ok(found) = field_bits(outgoing.wire, "activities")
  found
}

fn field_bits(wire: BitArray, key: String) -> Result(BitArray, Nil) {
  json_tree.from_raw(raw_json.wrap(wire))
  |> json_tree.field(key)
  |> result.try(json_tree.canonical)
}

fn wire_tree(outgoing: PresenceEvent) -> JsonTree {
  json_tree.deep(json_tree.from_raw(raw_json.wrap(outgoing.wire)))
}

fn fixture_tree(name: String) -> JsonTree {
  json_tree.deep(read_tree(fork_fixtures <> name))
}

// A client fixture's `activities`, as the presence stores them.
fn fixture_activities(name: String) -> Activities {
  let assert Ok(found) =
    fixture_tree(name)
    |> json_tree.field("activities")
    |> result.try(activities.parse_validated)
  found
}

fn request_fixture() -> JsonTree {
  json_tree.deep(read_tree(
    game_icons_fixtures <> "validate_activities_request.json",
  ))
}

fn request_activities() -> JsonTree {
  let assert Ok(found) = json_tree.field(request_fixture(), "activities")
  found
}

fn response_activities() -> Activities {
  let fixture =
    read_tree(game_icons_fixtures <> "validate_activities_response.json")
  let assert Ok(data) = json_tree.field(fixture, "data")
  let assert Ok(found) = activities.parse_response(json_tree.to_raw(data))
  found
}

fn answer_with_fixture() -> h.Reply {
  let assert Ok(text) =
    bit_array.to_string(read(
      game_icons_fixtures <> "validate_activities_response.json",
    ))
  h.Reply(200, text)
}

fn friend_row(user: Int) -> json.Json {
  json.object([
    #("id", json.string(int.to_string(user))),
    #("type", json.int(1)),
    #("user", h.user_json(user, False)),
  ])
}

// The canonical `activities` of `user`'s presence in a READY.
fn ready_activities(ready: Dynamic, user: Int) -> Result(BitArray, Nil) {
  json_tree.from_term(ready)
  |> json_tree.field("presences")
  |> result.try(json_tree.items)
  |> result.try(
    list.find(_, fn(entry) {
      json_tree.path(entry, ["user", "id"])
      |> result.try(json_tree.loose_int)
      == Ok(user)
    }),
  )
  |> result.try(json_tree.field(_, "activities"))
  |> result.try(json_tree.canonical)
}

// The last presence of `user` the observer receives before it goes quiet.
fn last_presence(
  observer: process.Subject(guild.GuildRequest),
  user: Int,
  found: option.Option(presence.Presence),
) -> option.Option(presence.Presence) {
  case scn.next_presence(observer, user, 1000) {
    Ok(next) -> last_presence(observer, user, Some(next))
    Error(Nil) -> found
  }
}

fn field(tree: JsonTree, key: String) -> JsonTree {
  let assert Ok(found) = json_tree.field(tree, key)
  found
}

fn without(tree: JsonTree, key: String) -> JsonTree {
  let assert Ok(changed) = json_tree.remove(tree, key)
  changed
}

fn canonical(tree: JsonTree) -> BitArray {
  let assert Ok(found) = json_tree.canonical(tree)
  found
}

fn canonical_bits(value: BitArray) -> BitArray {
  canonical(json_tree.from_raw(raw_json.wrap(value)))
}

fn empty_array() -> JsonTree {
  json_tree.Array([])
}

fn bits_text(value: BitArray) -> String {
  bit_array.to_string(value) |> result.unwrap("")
}

fn term(tree: JsonTree) -> Dynamic {
  let assert Ok(value) =
    json.parse(json.to_string(json_tree.to_json(tree)), decode.dynamic)
  value
}

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)

fn read(path: String) -> BitArray {
  let assert Ok(found) = read_file(path)
  found
}

fn read_tree(path: String) -> JsonTree {
  json_tree.from_raw(raw_json.wrap(read(path)))
}
