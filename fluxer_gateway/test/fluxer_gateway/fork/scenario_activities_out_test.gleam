// SPDX-License-Identifier: AGPL-3.0-or-later

// Presence activities out, the presence side (spec §4.6, Out): when a
// presence publishes, it merges the activities its sessions set (the side
// table rows Task 8 writes), keeps what a viewer may see, and puts them on
// every presence object it sends, `[]` when none. A change of activities
// alone publishes; the rows of sessions that left are forgotten, and rows of
// sessions the presence never lists are pruned.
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
import fluxer_gateway/fork/activities_store.{Entry}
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
  let user = new_user()
  let ref = session_ref(user)
  let gone = session_ref(user)
  let quest = fixture_activities("presence_update_activity.json")
  // A row of a session this presence never lists (it ended without the
  // presence hearing of it).
  put(user, gone, named("Gone"))
  put(user, ref, quest)
  let #(machine, effects) = connect(start(user, False, False), ref, 10, Online)
  let assert [first] = fanouts(effects)
  assert shown(first) == activities.to_bits(quest)
  let #(machine, _) = update(machine, ref, Online)
  assert activities_store.get(user_id(user), gone.id) == Error(Nil)
  assert result.is_ok(activities_store.get(user_id(user), ref.id))
  // A row written since the last publish (a session between Identify and its
  // connect) outlives one publish, and goes at the next.
  let arriving = session_ref(user)
  put(user, arriving, named("Arriving"))
  let #(machine, _) = update(machine, ref, Online)
  assert result.is_ok(activities_store.get(user_id(user), arriving.id))
  let #(_, _) = update(machine, ref, Online)
  assert activities_store.get(user_id(user), arriving.id) == Error(Nil)
  assert result.is_ok(activities_store.get(user_id(user), ref.id))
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
