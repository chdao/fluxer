// SPDX-License-Identifier: AGPL-3.0-or-later

// The passive bypass for the fork's five guild events (spec §4.1), on both
// of upstream's recipient paths: the reference path (`passive.should_receive`
// and its `bypasses/3`) and the indexed path (`dispatch/indexed.gleam`, which
// asks `passive.gate/1`), the latter with more recipients than the broadcast
// threshold (64), where the guild fans out through its broadcaster.

import fluxer_gateway/core/guild.{AsMember, Background}
import fluxer_gateway/core/id
import fluxer_gateway/core/json_tree
import fluxer_gateway/core/session.{SessionRef}
import fluxer_gateway/fork/events
import fluxer_gateway/guild/dispatch/event
import fluxer_gateway/guild/inbox
import fluxer_gateway/guild/sessions/entry
import fluxer_gateway/guild/sessions/passive
import fluxer_gateway/util/decode as id_decode
import gleam/bit_array
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/process
import gleam/int
import gleam/list
import gleam/option.{None}
import gleam/string
import support/guild_api
import support/guild_crowd
import support/guild_fixture as fixture
import support/guild_session as fake

const fixtures = "test/fixtures/fork/"

const guild_events = [
  #("GUILD_SOUNDBOARD_SOUND_CREATE", "guild_soundboard_sound_create.json"),
  #("GUILD_SOUNDBOARD_SOUND_UPDATE", "guild_soundboard_sound_update.json"),
  #("GUILD_SOUNDBOARD_SOUND_DELETE", "guild_soundboard_sound_delete.json"),
  #("GUILD_NAMEPLATES_UPDATE", "guild_nameplates_update.json"),
  #("GUILD_TAG_UPDATE", "guild_tag_update_forked.json"),
]

/// Names a passive session must keep missing in a large community: upstream
/// events gated to live sessions, the fork's user-scoped event, a near miss
/// and a name before normalisation.
const not_passing = [
  "GUILD_EMOJIS_UPDATE",
  "GUILD_STICKERS_UPDATE",
  "MESSAGE_CREATE",
  "TYPING_START",
  "GUILD_UPDATE",
  "VOICE_CHANNEL_EFFECT_SEND",
  "GUILD_SOUNDBOARD_SOUNDS_UPDATE",
  "guild_tag_update",
  "",
]

/// How many passive sessions the indexed test joins: over the guild's
/// broadcast threshold (`dispatch.gleam` `broadcast_fan_out`, 64).
const crowd_sessions = 70

fn names() -> List(String) {
  list.map(guild_events, fn(pair) { pair.0 })
}

pub fn passes_passive_names_exactly_the_five_test() {
  assert events.guild_events == names()
  assert list.filter(names(), events.passes_passive) == names()
  assert list.filter(not_passing, events.passes_passive) == []
}

pub fn gate_lets_every_fork_event_reach_passive_sessions_test() {
  list.each(names(), fn(name) {
    assert passive.gate(name) == passive.Everyone
  })
  assert passive.gate("GUILD_EMOJIS_UPDATE") == passive.Live
}

fn passive_entry(user: Int) -> entry.Entry {
  let assert Ok(user_id) = id.user_id(user)
  entry.new(
    ref: SessionRef(
      id: session.new_session_id(),
      user: user_id,
      inbox: process.new_subject(),
    ),
    pid: process.self(),
    monitor: process.monitor(process.self()),
    flags: session.no_flags(),
    bot: False,
    staff: None,
    mode: entry.Passive,
  )
}

fn no_roles() -> List(Int) {
  []
}

fn receives(found: entry.Entry, name: String) -> Bool {
  let data = json_tree.Object([#("guild_id", json_tree.String("1"))])
  passive.should_receive(found, name, event.facts(name, data), False, no_roles)
}

pub fn reference_path_bypasses_the_passive_filter_for_the_five_test() {
  let found = passive_entry(1)
  list.each(names(), fn(name) {
    assert receives(found, name) as { name <> " was filtered out" }
  })
  assert !receives(found, "GUILD_EMOJIS_UPDATE")
}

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

/// The fixture as the API would send it for `guild`.
fn payload_for(name: String, guild: Int) -> String {
  let text = read(name)
  let assert Ok(found) =
    decode.run(parse(text), decode.at(["guild_id"], decode.string))
  string.replace(
    text,
    "\"" <> found <> "\"",
    "\"" <> int.to_string(guild) <> "\"",
  )
}

fn send_guild_event(handle: inbox.Handle, name: String, text: String) -> Nil {
  process.send(handle.control, inbox.Dispatch(name, parse(text)))
}

fn big_guild() -> fixture.Guild {
  fixture.new(1)
  |> fixture.with_text(10)
  |> fixture.with_member(2, [])
  |> fixture.with_member(3, [])
  |> guild_crowd.with_members(100, 300)
}

fn passive_join(found: fake.FakeSession, handle: inbox.Handle) -> Nil {
  assert fake.is_joined(fake.join_with(
    found,
    handle,
    fake.request(found, Background, AsMember),
  ))
  let _ = fake.drain(found, 20)
  Nil
}

/// A listed event sent last: once a session has it, everything sent before
/// it has arrived or never will.
fn send_sentinel(handle: inbox.Handle, guild: Int) -> Nil {
  fixture.dispatch(
    handle,
    "CHANNEL_CREATE",
    fixture.channel(guild, 40, 0, None, []),
  )
}

/// The event names a session got up to and including the sentinel.
fn names_until_sentinel(found: fake.FakeSession) -> List(String) {
  collect_names(found, [])
}

fn collect_names(found: fake.FakeSession, acc: List(String)) -> List(String) {
  case process.receive(found.seen, 5000) {
    Error(Nil) -> list.reverse(acc)
    Ok(item) ->
      case fake.only_dispatches([item]) {
        [#("CHANNEL_CREATE", _)] -> list.reverse(["CHANNEL_CREATE", ..acc])
        [#(name, _)] -> collect_names(found, [name, ..acc])
        _ -> collect_names(found, acc)
      }
  }
}

pub fn a_passive_session_still_misses_an_unlisted_event_test() {
  use api <- guild_api.with_api
  let found = big_guild()
  let handle = fixture.started(api, found)
  let member = fake.start(2)
  passive_join(member, handle)
  send_guild_event(
    handle,
    "GUILD_EMOJIS_UPDATE",
    "{\"guild_id\":\"" <> int.to_string(found.id) <> "\",\"emojis\":[]}",
  )
  send_guild_event(
    handle,
    "GUILD_TAG_UPDATE",
    payload_for("guild_tag_update_forked.json", found.id),
  )
  send_sentinel(handle, found.id)
  let watched = ["GUILD_EMOJIS_UPDATE", "GUILD_TAG_UPDATE", "CHANNEL_CREATE"]
  assert list.filter(names_until_sentinel(member), list.contains(watched, _))
    == ["GUILD_TAG_UPDATE", "CHANNEL_CREATE"]
  fake.stop(member)
  fixture.stop(found)
}

pub fn indexed_path_reaches_a_crowd_of_passive_sessions_test() {
  use api <- guild_api.with_api
  let found = big_guild()
  let handle = fixture.started(api, found)
  let crowd =
    int.range(100, 100 + crowd_sessions, [], fn(acc, user) {
      let member = fake.start(user)
      passive_join(member, handle)
      [member, ..acc]
    })
  let sent =
    list.map(guild_events, fn(pair) { #(pair.0, payload_for(pair.1, found.id)) })
  list.each(sent, fn(pair) { send_guild_event(handle, pair.0, pair.1) })
  send_sentinel(handle, found.id)
  let wanted = list.append(names(), ["CHANNEL_CREATE"])
  list.each(crowd, fn(member) {
    assert list.filter(names_until_sentinel(member), list.contains(wanted, _))
      == wanted
      as "a passive session in the crowd missed a fork event"
  })
  list.each(crowd, fake.stop)
  fixture.stop(found)
}
