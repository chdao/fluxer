// SPDX-License-Identifier: AGPL-3.0-or-later

// Preset name banners against the shared fixtures in
// `packages/constants/fixtures/preset_banners/`: READY's `gateway_features`
// lists `preset_banners` last (`ready_gateway_features.json`), and a member's
// `cosmetics.preset` passes through the guild copy unchanged
// (`member_with_preset.json`, and `wear_response.json` with a name banner
// too). The gateway has no preset code; these tests pin that it needs none.

import fluxer_gateway/core/guild.{AsMember, Focused}
import fluxer_gateway/core/guild_create.{type GuildCreate}
import fluxer_gateway/core/id
import fluxer_gateway/core/raw_json
import fluxer_gateway/core/session
import fluxer_gateway/fork/gateway_features
import fluxer_gateway/guild/inbox.{type Handle}
import fluxer_gateway/nif
import fluxer_gateway/session/ready.{Build, ReadyData}
import fluxer_gateway/session/seed
import fluxer_gateway/util/decode as id_decode
import gleam/bit_array
import gleam/dict
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/int
import gleam/json.{type Json}
import gleam/list
import gleam/option.{None, Some}
import gleam/result
import gleam/string
import support/guild_api
import support/guild_fixture as fixture
import support/guild_session as fake

const shared = "../packages/constants/fixtures/"

const always_on = ["presence_activities", "member_cosmetics", "game_icons"]

/// The member fixtures wearing a preset, and the user each becomes here.
const preset_members = [
  #(2, "preset_banners/member_with_preset.json"),
  #(3, "preset_banners/wear_response.json"),
]

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)

fn read(name: String) -> String {
  let assert Ok(bytes) = read_file(shared <> name)
  let assert Ok(text) = bit_array.to_string(bytes)
  text
}

fn parse(text: String) -> Dynamic {
  let assert Ok(value) = id_decode.decode_json(<<text:utf8>>)
  value
}

fn at(value: Dynamic, path: List(String)) -> Result(Dynamic, Nil) {
  decode.run(value, decode.at(path, decode.dynamic))
  |> result.replace_error(Nil)
}

// READY

pub fn preset_banners_is_last_in_the_ready_fixture_test() {
  let expected = fixture_features()
  assert list.last(expected) == Ok("preset_banners")
  assert expected == list.append(always_on, gateway_features.opt_in())
}

pub fn ready_matches_the_preset_fixture_test() {
  let expected = fixture_features()
  // The API names its opt-ins in its own order, with an unknown name.
  let enabled =
    expected
    |> list.filter(fn(name) { !list.contains(always_on, name) })
    |> list.reverse
    |> list.append(["not_a_feature"])
  list.each([False, True], fn(bot) {
    let fields =
      ready_payload(
        session_answer(
          bot,
          json.to_string(json.array(enabled, json.string)),
          "[]",
        ),
        bot,
      )
    assert ready_features(fields) == Ok(expected)
  })
}

pub fn preset_banners_off_for_everyone_leaves_it_out_test() {
  let expected = fixture_features()
  let enabled =
    list.filter(expected, fn(name) { !list.contains(always_on, name) })
  let fields =
    ready_payload(
      session_answer(
        False,
        json.to_string(json.array(enabled, json.string)),
        "[\"preset_banners\"]",
      ),
      False,
    )
  assert ready_features(fields)
    == Ok(list.filter(expected, fn(name) { name != "preset_banners" }))
}

fn fixture_features() -> List(String) {
  let assert Ok(expected) =
    json.parse(
      read("preset_banners/ready_gateway_features.json"),
      decode.at(["gateway_features"], decode.list(decode.string)),
    )
  expected
}

// The fork API's session answer: both feature keys at the top level.
fn session_answer(bot: Bool, enabled: String, disabled: String) -> BitArray {
  <<
    "{\"user\":{\"id\":\"123456789012345678\",\"username\":\"u\",\"bot\":":utf8,
    json.to_string(json.bool(bot)):utf8,
    "},\"enabled_gateway_features\":":utf8,
    enabled:utf8,
    ",\"disabled_gateway_features\":":utf8,
    disabled:utf8,
    ",\"read_states\":[]}":utf8,
  >>
}

fn identify() -> session.Identify {
  session.Identify(
    token: "token",
    properties: session.ClientProperties(os: "", browser: "", device: ""),
    shard: None,
    presence: None,
    flags: session.no_flags(),
    ignored_events: [],
    initial_guild_id: None,
    e2ee_capable: False,
    mobile: False,
    latitude: None,
    longitude: None,
  )
}

fn ready_payload(answer: BitArray, bot: Bool) -> dict.Dict(String, Dynamic) {
  let assert Ok(Nil) = nif.load()
  let assert Ok(found) =
    seed.from_api(session.new_session_id(), identify(), 1, answer)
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
    json.parse_bits(
      raw_json.to_bits(built.payload),
      decode.dict(decode.string, decode.dynamic),
    )
  fields
}

fn ready_features(
  fields: dict.Dict(String, Dynamic),
) -> Result(List(String), Nil) {
  case dict.get(fields, "gateway_features") {
    Ok(value) ->
      decode.run(value, decode.list(decode.string))
      |> result.replace_error(Nil)
    Error(Nil) -> Error(Nil)
  }
}

// The member's cosmetics

pub fn member_with_preset_passes_through_unchanged_test() {
  use api <- guild_api.with_api
  let texts = member_texts()
  let found = guild_with(texts)
  let handle = fixture.started(api, found)
  list.each(texts, fn(pair) {
    let #(user, text) = pair
    let want = cosmetics_of(text)
    let label = int.to_string(user)
    assert at(want, ["preset"]) == Ok(dynamic.string("ocean"))
    assert at(stored_member(handle, user), ["cosmetics"]) == Ok(want)
      as { "guild load changed the cosmetics of " <> label }
    let member = fake.start(user)
    let created = joined(member, handle)
    let assert Ok(in_create) = member_in(guild_create_value(created), user)
      as { "GUILD_CREATE has no member " <> label }
    assert at(in_create, ["cosmetics"]) == Ok(want)
      as { "GUILD_CREATE changed the cosmetics of " <> label }
    let assert Ok(in_ready) = member_in(ready_guild(created), user)
      as { "READY has no member " <> label }
    assert at(in_ready, ["cosmetics"]) == Ok(want)
      as { "READY changed the cosmetics of " <> label }
    fake.stop(member)
  })
  fixture.stop(found)
}

pub fn guild_member_update_puts_on_and_takes_off_the_preset_test() {
  use api <- guild_api.with_api
  let user = 2
  let with_preset = member_text("preset_banners/member_with_preset.json", user)
  let without_preset = without_cosmetic(with_preset, "preset")
  let found = guild_with([#(user, without_preset)])
  let handle = fixture.started(api, found)
  let member = fake.start(user)
  let _ = joined(member, handle)

  fixture.dispatch(
    handle,
    "GUILD_MEMBER_UPDATE",
    guild_member_update(found.id, with_preset),
  )
  let assert Some(worn) = fake.await_event(member, "GUILD_MEMBER_UPDATE", 2000)
  assert at(worn, ["cosmetics"]) == Ok(cosmetics_of(with_preset))
  fixture.sync(handle)
  assert at(stored_member(handle, user), ["cosmetics"])
    == Ok(cosmetics_of(with_preset))

  // Taken off: the API sends the cosmetics without `preset`.
  fixture.dispatch(
    handle,
    "GUILD_MEMBER_UPDATE",
    guild_member_update(found.id, without_preset),
  )
  let assert Some(cleared) =
    fake.await_event(member, "GUILD_MEMBER_UPDATE", 2000)
  assert at(cleared, ["cosmetics", "preset"]) == Error(Nil)
  fixture.sync(handle)
  assert at(stored_member(handle, user), ["cosmetics"])
    == Ok(cosmetics_of(without_preset))
  fake.stop(member)
  fixture.stop(found)
}

/// A member fixture as the API would send it for `user`.
fn member_text(name: String, user: Int) -> String {
  let text = read(name)
  let assert Ok(old) =
    decode.run(parse(text), decode.at(["user", "id"], decode.string))
  string.replace(text, "\"" <> old <> "\"", "\"" <> int.to_string(user) <> "\"")
}

fn member_texts() -> List(#(Int, String)) {
  list.map(preset_members, fn(pair) { #(pair.0, member_text(pair.1, pair.0)) })
}

/// The member with one key taken out of its `cosmetics`.
fn without_cosmetic(text: String, key: String) -> String {
  let assert Ok(fields) = raw_json.fields(raw_json.wrap(<<text:utf8>>))
  let assert Ok(cosmetics) = list.key_find(fields, "cosmetics")
  let assert Ok(kept) = raw_json.fields(cosmetics)
  let cosmetics = raw_json.object(list.filter(kept, fn(pair) { pair.0 != key }))
  fields
  |> list.key_set("cosmetics", cosmetics)
  |> raw_json.object
  |> raw_json.to_bits
  |> bit_array.to_string
  |> result.unwrap("")
}

fn cosmetics_of(text: String) -> Dynamic {
  let assert Ok(found) = at(parse(text), ["cosmetics"])
  found
}

fn guild_with(members: List(#(Int, String))) -> fixture.Guild {
  let base = fixture.new(1) |> fixture.with_text(10)
  fixture.Guild(
    ..base,
    members: list.append(
      base.members,
      list.map(members, fn(pair) {
        #(pair.0, raw_json.to_json(raw_json.wrap(<<pair.1:utf8>>)))
      }),
    ),
  )
}

fn stored_member(handle: Handle, user: Int) -> Dynamic {
  let assert Ok(user_id) = id.user_id(user)
  let assert Ok(value) = fixture.ask(handle, inbox.GetMember(user_id))
  let assert Ok(member) = at(parse(json.to_string(value)), ["member_data"])
  member
}

fn joined(found: fake.FakeSession, handle: Handle) -> GuildCreate {
  let reply =
    fake.join_with(found, handle, fake.request(found, Focused, AsMember))
  let assert guild.Joined(guild_create:, ..) = reply
  let _ = fake.drain(found, 50)
  guild_create
}

fn guild_create_value(created: GuildCreate) -> Dynamic {
  fake.parse(guild_create.to_raw(created))
}

/// The guild as READY carries it, built from that GUILD_CREATE.
fn ready_guild(created: GuildCreate) -> Dynamic {
  let assert Ok(Nil) = nif.load()
  let built =
    ready.assemble(Build(
      data: ReadyData(
        fields: [#("user", raw_json.wrap(<<"{\"id\":\"1\"}">>))],
        relationships: [],
        users: dict.new(),
        sessions: raw_json.wrap(<<"[]">>),
      ),
      session_id: "abc",
      version: 1,
      shard: None,
      bot: False,
      staff: False,
      guilds: [guild_create.guild(created)],
      collected: [created],
      presences: [],
      timings: None,
    ))
  let assert Ok([found]) =
    decode.run(
      fake.parse(built.payload),
      decode.at(["guilds"], decode.list(decode.dynamic)),
    )
  found
}

fn member_in(guild_value: Dynamic, user: Int) -> Result(Dynamic, Nil) {
  decode.run(guild_value, decode.at(["members"], decode.list(decode.dynamic)))
  |> result.unwrap([])
  |> list.find(fn(member) {
    decode.run(member, decode.at(["user", "id"], decode.string))
    == Ok(int.to_string(user))
  })
}

/// GUILD_MEMBER_UPDATE as the API sends it: the member with `guild_id`.
fn guild_member_update(guild: Int, member: String) -> Json {
  let assert Ok(fields) = raw_json.fields(raw_json.wrap(<<member:utf8>>))
  fields
  |> list.map(fn(pair) { #(pair.0, raw_json.to_json(pair.1)) })
  |> list.key_set("guild_id", json.string(int.to_string(guild)))
  |> json.object
}
