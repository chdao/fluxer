// SPDX-License-Identifier: AGPL-3.0-or-later

// What upstream's Gleam gateway already does with the fork's events and
// READY, before any fork code exists (spec findings 1, 2 and 5). The tests
// named `..._today` pin a gap the port closes; Tasks 2 and 3 invert them
// (Task 3's is now `passive_session_in_a_large_community_gets_every_fork_event`).

import fluxer_gateway/core/guild.{AsMember, Background, Focused}
import fluxer_gateway/core/presence.{Online}
import fluxer_gateway/core/raw_json
import fluxer_gateway/core/session
import fluxer_gateway/guild/inbox
import fluxer_gateway/nif
import fluxer_gateway/presence/client
import fluxer_gateway/presence/rpc
import fluxer_gateway/session/ready.{Build}
import fluxer_gateway/session/seed
import fluxer_gateway/util/decode as id_decode
import gleam/bit_array
import gleam/dict
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/process
import gleam/int
import gleam/json
import gleam/list
import gleam/option.{None, Some}
import gleam/result
import gleam/string
import support/guild_api
import support/guild_crowd
import support/guild_fixture as fixture
import support/guild_session as fake
import support/presence_scenario as scn

const fixtures = "test/fixtures/fork/"

/// The five guild events the fork's API sends through `guild.dispatch`,
/// with the client fixture each one must match.
const guild_events = [
  #("GUILD_SOUNDBOARD_SOUND_CREATE", "guild_soundboard_sound_create.json"),
  #("GUILD_SOUNDBOARD_SOUND_UPDATE", "guild_soundboard_sound_update.json"),
  #("GUILD_SOUNDBOARD_SOUND_DELETE", "guild_soundboard_sound_delete.json"),
  #("GUILD_NAMEPLATES_UPDATE", "guild_nameplates_update.json"),
  #("GUILD_TAG_UPDATE", "guild_tag_update_forked.json"),
]

/// Further client fixtures for the same event names.
const more_guild_payloads = [
  #("GUILD_TAG_UPDATE", "guild_tag_update_event.json"),
  #("GUILD_TAG_UPDATE", "guild_tag_update_removed_event.json"),
]

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)

fn read(name: String) -> String {
  let assert Ok(bytes) = read_file(fixtures <> name)
  let assert Ok(text) = bit_array.to_string(bytes)
  text
}

fn parse(text: String) -> Dynamic {
  let assert Ok(value) = id_decode.decode_json(<<text:utf8>>)
  value
}

fn guild_id_of(text: String) -> String {
  let assert Ok(found) =
    decode.run(parse(text), decode.at(["guild_id"], decode.string))
  found
}

/// The fixture as the API would send it for `guild`: its guild id, wherever
/// it appears (the nameplates list repeats it), becomes the test guild's.
fn payload_for(name: String, guild: Int) -> String {
  let text = read(name)
  string.replace(
    text,
    "\"" <> guild_id_of(text) <> "\"",
    "\"" <> int.to_string(guild) <> "\"",
  )
}

fn send_guild_event(handle: inbox.Handle, event: String, text: String) -> Nil {
  process.send(handle.control, inbox.Dispatch(event, parse(text)))
}

fn big_guild() -> fixture.Guild {
  fixture.new(1)
  |> fixture.with_text(10)
  |> fixture.with_member(2, [])
  |> fixture.with_member(3, [])
  |> guild_crowd.with_members(100, 300)
}

fn active_join(found: fake.FakeSession, handle: inbox.Handle) -> Nil {
  assert fake.is_joined(fake.join_with(
    found,
    handle,
    fake.request(found, Focused, AsMember),
  ))
  let _ = fake.drain(found, 50)
  Nil
}

fn passive_join(found: fake.FakeSession, handle: inbox.Handle) -> Nil {
  assert fake.is_joined(fake.join_with(
    found,
    handle,
    fake.request(found, Background, AsMember),
  ))
  let _ = fake.drain(found, 50)
  Nil
}

fn fork_event_names() -> List(String) {
  list.map(guild_events, fn(pair) { pair.0 })
}

pub fn fork_guild_events_reach_active_sessions_test() {
  use api <- guild_api.with_api
  let found = big_guild()
  let handle = fixture.started(api, found)
  let member = fake.start(2)
  active_join(member, handle)
  list.each(list.append(guild_events, more_guild_payloads), fn(pair) {
    let #(event, name) = pair
    let sent = payload_for(name, found.id)
    send_guild_event(handle, event, sent)
    let assert Some(got) = fake.await_event(member, event, 2000)
      as { event <> " did not reach an active session" }
    assert got == parse(sent)
    assert fake.text_at(got, ["guild_id"]) == Some(int.to_string(found.id))
  })
  fake.stop(member)
  fixture.stop(found)
}

pub fn a_lowercase_event_name_is_accepted_test() {
  use api <- guild_api.with_api
  let found = big_guild()
  let handle = fixture.started(api, found)
  let member = fake.start(2)
  active_join(member, handle)
  let sent = payload_for("guild_tag_update_forked.json", found.id)
  send_guild_event(handle, "guild_tag_update", sent)
  let assert Some(got) = fake.await_event(member, "GUILD_TAG_UPDATE", 2000)
  assert got == parse(sent)
  fake.stop(member)
  fixture.stop(found)
}

pub fn passive_session_in_a_large_community_gets_every_fork_event_test() {
  use api <- guild_api.with_api
  let found = big_guild()
  let handle = fixture.started(api, found)
  let active = fake.start(2)
  let passive = fake.start(3)
  active_join(active, handle)
  passive_join(passive, handle)
  list.each(guild_events, fn(pair) {
    send_guild_event(handle, pair.0, payload_for(pair.1, found.id))
  })
  // A listed event after them: the passive session got it, so it has had
  // every fork event sent before it.
  fixture.dispatch(
    handle,
    "CHANNEL_CREATE",
    fixture.channel(found.id, 40, 0, None, []),
  )
  fixture.sync(handle)
  let active_events = fake.events(active, 200)
  let passive_events = fake.events(passive, 200)
  assert list.filter(active_events, list.contains(fork_event_names(), _))
    == fork_event_names()
  assert list.filter(passive_events, list.contains(fork_event_names(), _))
    == fork_event_names()
  assert list.contains(passive_events, "CHANNEL_CREATE")
  fake.stop(active)
  fake.stop(passive)
  fixture.stop(found)
}

fn presence_dispatch(user: Int, event: String, data: String) {
  let payload =
    json.object([
      #("user_id", json.string(int.to_string(user))),
      #("event", json.string(event)),
      #("data", json.string("__data__")),
    ])
    |> json.to_string
    |> string.replace("\"__data__\"", data)
  case rpc.handle_raw("presence.dispatch", raw_json.wrap(<<payload:utf8>>)) {
    Ok(outcome) -> outcome
    Error(Nil) -> Ok(json.string("presence.dispatch was not routed"))
  }
}

fn effect_payloads(found: scn.FakeSession) -> List(Dynamic) {
  scn.drain_seen(found, 150)
  |> scn.dispatches("VOICE_CHANNEL_EFFECT_SEND")
  |> list.map(fn(raw) { parse(bits_text(raw_json.to_bits(raw))) })
}

fn bits_text(bits: BitArray) -> String {
  bit_array.to_string(bits) |> result.unwrap("")
}

pub fn voice_channel_effect_send_reaches_only_that_users_sessions_test() {
  let listener = 7_900_000_000_000_001
  let other = 7_900_000_000_000_002
  let first = scn.fake_session(listener, 9001)
  let second = scn.fake_session(listener, 9002)
  let bystander = scn.fake_session(other, 9003)
  let first_link = scn.connect(first, Online, [])
  let second_link = scn.connect(second, Online, [])
  let other_link = scn.connect(bystander, Online, [])
  scn.sync(listener)
  scn.sync(other)
  let _ = scn.drain_seen(first, 50)
  let _ = scn.drain_seen(second, 50)
  let _ = scn.drain_seen(bystander, 50)
  let sent = read("voice_channel_effect_send.json")
  assert presence_dispatch(listener, "VOICE_CHANNEL_EFFECT_SEND", sent)
    == Ok(json.bool(True))
  scn.sync(listener)
  assert effect_payloads(first) == [parse(sent)]
  assert effect_payloads(second) == [parse(sent)]
  assert effect_payloads(bystander) == []
  client.session_disconnect(first_link)
  client.session_disconnect(second_link)
  client.session_disconnect(other_link)
}

fn identify() -> session.Identify {
  session.Identify(
    token: "token",
    properties: session.ClientProperties(os: "", browser: "", device: ""),
    shard: None,
    presence: None,
    flags: session.IdentifyFlags(
      debounce_message_reactions: False,
      channel_threads: True,
      guild_visits: True,
      stage_channels: False,
      unread_counts: False,
    ),
    ignored_events: [],
    initial_guild_id: None,
    e2ee_capable: False,
    mobile: False,
    latitude: None,
    longitude: None,
  )
}

/// The session answer of the fork's API (`RpcService.ts`): both internal
/// feature keys at the top level, beside the rest of READY.
fn session_answer(bot: Bool) -> BitArray {
  let user =
    "{\"id\":\"123456789012345678\",\"username\":\"u\",\"bot\":"
    <> json.to_string(json.bool(bot))
    <> "}"
  <<
    "{\"user\":":utf8, user:utf8,
    ",\"enabled_gateway_features\":[\"personal_nameplates\",\"flag_banners\",\"guild_tags\",\"nameplate_switches_external\",\"unread_counts\"]":utf8,
    ",\"disabled_gateway_features\":[\"flag_banners\"]":utf8,
    ",\"read_states\":[]}":utf8,
  >>
}

fn ready_keys(bot: Bool) -> List(String) {
  let assert Ok(Nil) = nif.load()
  let assert Ok(found) =
    seed.from_api(session.new_session_id(), identify(), 1, session_answer(bot))
  let assert Some(data) = found.ready
  let built =
    ready.assemble(Build(
      data:,
      session_id: "abc",
      version: 1,
      shard: None,
      bot:,
      staff: False,
      guilds: [],
      collected: [],
      presences: [],
      timings: None,
    ))
  let assert Ok(fields) =
    decode.run(
      parse(bits_text(raw_json.to_bits(built.payload))),
      decode.dict(decode.string, decode.dynamic),
    )
  dict.keys(fields)
}

pub fn ready_carries_gateway_features_and_no_api_keys_test() {
  list.each([False, True], fn(bot) {
    let keys = ready_keys(bot)
    assert !list.contains(keys, "enabled_gateway_features")
    assert !list.contains(keys, "disabled_gateway_features")
    assert list.contains(keys, "gateway_features")
  })
}
