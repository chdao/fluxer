// SPDX-License-Identifier: AGPL-3.0-or-later

// The guild copy keeps what the fork's API puts on a guild and its members
// (spec finding 3, §4.4): `nameplate_flags` and the guild's `tag` as sent,
// and a member's `cosmetics` (name banner, personal banner, flag, font,
// preset) through guild load, READY, GUILD_CREATE, GUILD_MEMBER_UPDATE and
// the member list. The guild keeps its properties and members as raw wire,
// so none of this needs fork code; these tests pin it.

import fluxer_gateway/core/guild.{AsMember, Focused}
import fluxer_gateway/core/guild_create.{type GuildCreate}
import fluxer_gateway/core/id
import fluxer_gateway/core/raw_json
import fluxer_gateway/core/session
import fluxer_gateway/guild/inbox.{type Handle}
import fluxer_gateway/nif
import fluxer_gateway/session/ready.{Build, ReadyData}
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

/// The base guild of the flag banner fixtures, whose `nameplate_flags` the
/// tests set to each value the API sends.
const flags_guild = "flag_banners/guild_with_nameplate_flags_4.json"

/// Every guild fixture that carries `nameplate_flags`, with its value.
const flag_fixtures = [
  #("flag_banners/guild_with_nameplate_flags_4.json", 4),
  #("flag_banners/guild_with_nameplate_flags_5.json", 5),
  #("guild_tags/guild_with_tag.json", 8),
  #("personal_nameplates/guild_with_nameplate_flags.json", 19),
]

/// The member fixtures with `cosmetics`, and the user each becomes here.
const cosmetic_members = [
  #(2, "flag_banners/member_with_flag.json"),
  #(3, "flag_banners/member_with_subdivision_flag.json"),
  #(4, "personal_nameplates/member_with_personal.json"),
]

/// The keys no shared fixture on this branch carries: an instance font and a
/// preset banner (the preset banners branch's
/// `preset_banners/member_with_preset.json` has `"preset": "ocean"`).
const font_and_preset =
  "{\"nameplate\":{\"id\":\"1445000000000000001\",\"asset\":\"a_5d41402a\",\"personal\":true},\"name_font\":{\"id\":\"1450000000000000001\",\"asset\":\"9f8e7d6c\",\"format\":\"ttf\",\"family\":\"Cube Sans\"},\"preset\":\"ocean\"}"

const font_and_preset_user = 5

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

fn raw(text: String) -> Json {
  raw_json.to_json(raw_json.wrap(<<text:utf8>>))
}

fn at(value: Dynamic, path: List(String)) -> Result(Dynamic, Nil) {
  decode.run(value, decode.at(path, decode.dynamic))
  |> result.replace_error(Nil)
}

/// The key is present and JSON null.
fn null_at(value: Dynamic, path: List(String)) -> Bool {
  decode.run(value, decode.at(path, decode.optional(decode.dynamic)))
  == Ok(None)
}

fn int_at(value: Dynamic, path: List(String)) -> Result(Int, Nil) {
  decode.run(value, decode.at(path, decode.int))
  |> result.replace_error(Nil)
}

/// A guild built from a shared guild fixture: its properties as sent, with
/// the test's own guild id and owner.
fn guild_from(name: String, overrides: List(#(String, Json))) -> fixture.Guild {
  let assert Ok(fields) = raw_json.fields(raw_json.wrap(<<read(name):utf8>>))
  let properties =
    fields
    |> list.filter(fn(pair) { pair.0 != "id" && pair.0 != "owner_id" })
    |> list.map(fn(pair) { #(pair.0, raw_json.to_json(pair.1)) })
    |> list.fold(overrides, _, fn(acc, pair) {
      list.key_set(acc, pair.0, pair.1)
    })
  fixture.Guild(..fixture.new(1), properties:)
  |> fixture.with_text(10)
}

/// A member fixture as the API would send it for `user`.
fn member_text(name: String, user: Int) -> String {
  let text = read(name)
  let assert Ok(old) =
    decode.run(parse(text), decode.at(["user", "id"], decode.string))
  string.replace(text, "\"" <> old <> "\"", "\"" <> int.to_string(user) <> "\"")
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

fn font_and_preset_text(user: Int) -> String {
  let base = member_text("flag_banners/member_with_flag.json", user)
  let assert Ok(fields) = raw_json.fields(raw_json.wrap(<<base:utf8>>))
  fields
  |> list.key_set("cosmetics", raw_json.wrap(<<font_and_preset:utf8>>))
  |> raw_json.object
  |> raw_json.to_bits
  |> bit_array.to_string
  |> result.unwrap("")
}

/// Every member this file checks: user, the wire the API sends.
fn member_texts() -> List(#(Int, String)) {
  list.map(cosmetic_members, fn(pair) { #(pair.0, member_text(pair.1, pair.0)) })
  |> list.append([
    #(font_and_preset_user, font_and_preset_text(font_and_preset_user)),
  ])
}

fn with_cosmetic_members(found: fixture.Guild) -> fixture.Guild {
  fixture.Guild(
    ..found,
    members: list.append(
      found.members,
      list.map(member_texts(), fn(pair) { #(pair.0, raw(pair.1)) }),
    ),
  )
}

fn cosmetics_of(text: String) -> Dynamic {
  let assert Ok(found) = at(parse(text), ["cosmetics"])
  found
}

fn stored_guild(handle: Handle) -> Dynamic {
  let assert Ok(value) = fixture.ask(handle, inbox.GetGuildData(None))
  parse(json.to_string(value))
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

fn guild_update(
  found: fixture.Guild,
  name: String,
  changes: List(#(String, Json)),
) -> Json {
  let assert Ok(fields) = raw_json.fields(raw_json.wrap(<<read(name):utf8>>))
  let base =
    fields
    |> list.map(fn(pair) { #(pair.0, raw_json.to_json(pair.1)) })
    |> list.key_set("id", json.string(int.to_string(found.id)))
    |> list.key_set("owner_id", json.string(int.to_string(found.owner)))
  list.fold(changes, base, fn(acc, pair) { list.key_set(acc, pair.0, pair.1) })
  |> json.object
}

pub fn nameplate_flags_survive_load_ready_and_guild_create_test() {
  use api <- guild_api.with_api
  let set =
    list.map([1, 4, 5, 8, 13], fn(value) { #(flags_guild, value, True) })
  let as_sent = list.map(flag_fixtures, fn(pair) { #(pair.0, pair.1, False) })
  list.each(list.append(set, as_sent), fn(item) {
    let #(name, value, override) = item
    let overrides = case override {
      True -> [#("nameplate_flags", json.int(value))]
      False -> []
    }
    let found = guild_from(name, overrides)
    let handle = fixture.started(api, found)
    let label = name <> " " <> int.to_string(value)
    assert int_at(stored_guild(handle), ["nameplate_flags"]) == Ok(value)
      as { "guild load lost nameplate_flags: " <> label }
    let owner = fake.start(1)
    let created = joined(owner, handle)
    assert int_at(guild_create_value(created), ["properties", "nameplate_flags"])
      == Ok(value)
      as { "GUILD_CREATE lost nameplate_flags: " <> label }
    assert int_at(ready_guild(created), ["properties", "nameplate_flags"])
      == Ok(value)
      as { "READY lost nameplate_flags: " <> label }
    fake.stop(owner)
    fixture.stop(found)
  })
}

pub fn guild_update_clearing_nameplate_flags_leaves_0_test() {
  use api <- guild_api.with_api
  let found =
    guild_from("guild_tags/guild_with_tag.json", [
      #("nameplate_flags", json.int(13)),
    ])
  let handle = fixture.started(api, found)
  let owner = fake.start(1)
  let _ = joined(owner, handle)
  let sent =
    guild_update(found, "guild_tags/guild_with_tag.json", [
      #("nameplate_flags", json.int(0)),
    ])
  fixture.dispatch(handle, "GUILD_UPDATE", sent)
  let assert Some(got) = fake.await_event(owner, "GUILD_UPDATE", 2000)
  assert int_at(got, ["nameplate_flags"]) == Ok(0)
  fixture.sync(handle)
  assert int_at(stored_guild(handle), ["nameplate_flags"]) == Ok(0)
  fake.stop(owner)
  // A session joining after the update sees 0 in GUILD_CREATE and READY.
  let fresh = fake.start(1)
  let created = joined(fresh, handle)
  assert int_at(guild_create_value(created), ["properties", "nameplate_flags"])
    == Ok(0)
  assert int_at(ready_guild(created), ["properties", "nameplate_flags"])
    == Ok(0)
  fake.stop(fresh)
  fixture.stop(found)
}

pub fn guild_tag_object_survives_test() {
  use api <- guild_api.with_api
  let tagged = "guild_tags/guild_with_tag.json"
  let assert Ok(tag) = at(parse(read(tagged)), ["tag"])
  let found = guild_from(tagged, [])
  let handle = fixture.started(api, found)
  assert at(stored_guild(handle), ["tag"]) == Ok(tag)
  let owner = fake.start(1)
  let created = joined(owner, handle)
  assert at(guild_create_value(created), ["properties", "tag"]) == Ok(tag)
  assert at(ready_guild(created), ["properties", "tag"]) == Ok(tag)
  // The API takes the tag off with `"tag": null` (guild_without_tag.json);
  // the merge keeps the key, with null.
  fixture.dispatch(
    handle,
    "GUILD_UPDATE",
    guild_update(found, "guild_tags/guild_without_tag.json", []),
  )
  let assert Some(cleared) = fake.await_event(owner, "GUILD_UPDATE", 2000)
  assert null_at(cleared, ["tag"])
  fixture.sync(handle)
  assert null_at(stored_guild(handle), ["tag"])
  // And puts it back with the whole object.
  fixture.dispatch(handle, "GUILD_UPDATE", guild_update(found, tagged, []))
  let assert Some(restored) = fake.await_event(owner, "GUILD_UPDATE", 2000)
  assert at(restored, ["tag"]) == Ok(tag)
  fixture.sync(handle)
  assert at(stored_guild(handle), ["tag"]) == Ok(tag)
  fake.stop(owner)
  fixture.stop(found)
}

fn list_members(update: Dynamic) -> List(Dynamic) {
  let ops =
    decode.run(update, decode.at(["ops"], decode.list(decode.dynamic)))
    |> result.unwrap([])
  list.flat_map(ops, fn(op) {
    let items =
      decode.run(op, decode.at(["items"], decode.list(decode.dynamic)))
      |> result.unwrap([])
    let single = case at(op, ["item"]) {
      Ok(item) -> [item]
      Error(Nil) -> []
    }
    list.filter_map(list.append(items, single), fn(item) {
      at(item, ["member"])
    })
  })
}

fn listed(members: List(Dynamic), user: Int) -> Result(Dynamic, Nil) {
  list.find(members, fn(member) {
    decode.run(member, decode.at(["user", "id"], decode.string))
    == Ok(int.to_string(user))
  })
}

fn subscribe_list(found: fake.FakeSession, handle: Handle) -> Nil {
  fake.op(
    found,
    handle,
    session.LazyRequest(
      fixture.to_dynamic(
        json.object([
          #(
            "member_list_channels",
            json.object([
              #("10", json.preprocessed_array([json.array([0, 99], json.int)])),
            ]),
          ),
        ]),
      ),
    ),
  )
}

/// Waits for a member list update that lists `user`, and returns its row.
fn await_list_row(
  found: fake.FakeSession,
  user: Int,
  tries: Int,
) -> Result(Dynamic, Nil) {
  case tries {
    0 -> Error(Nil)
    _ ->
      case fake.await_event(found, "GUILD_MEMBER_LIST_UPDATE", 1000) {
        None -> Error(Nil)
        Some(update) ->
          case listed(list_members(update), user) {
            Ok(row) -> Ok(row)
            Error(Nil) -> await_list_row(found, user, tries - 1)
          }
      }
  }
}

pub fn member_cosmetics_pass_through_test() {
  use api <- guild_api.with_api
  let texts = member_texts()
  let found =
    guild_from(flags_guild, [#("nameplate_flags", json.int(0))])
    |> with_cosmetic_members
  let handle = fixture.started(api, found)

  // Guild load: the stored member, and the member's own GUILD_CREATE and
  // READY (a lazy GUILD_CREATE carries only the joining member).
  list.each(texts, fn(pair) {
    let #(user, text) = pair
    let want = cosmetics_of(text)
    let label = int.to_string(user)
    assert at(stored_member(handle, user), ["cosmetics"]) == Ok(want)
      as { "guild load lost cosmetics of " <> label }
    let session = fake.start(user)
    let created = joined(session, handle)
    let assert Ok(in_create) = member_in(guild_create_value(created), user)
      as { "GUILD_CREATE has no member " <> label }
    assert at(in_create, ["cosmetics"]) == Ok(want)
      as { "GUILD_CREATE lost cosmetics of " <> label }
    let assert Ok(in_ready) = member_in(ready_guild(created), user)
      as { "READY has no member " <> label }
    assert at(in_ready, ["cosmetics"]) == Ok(want)
      as { "READY lost cosmetics of " <> label }
    fake.stop(session)
  })

  // The member list row.
  let owner = fake.start(1)
  let _ = joined(owner, handle)
  subscribe_list(owner, handle)
  let assert Some(sync) =
    fake.await_event(owner, "GUILD_MEMBER_LIST_UPDATE", 2000)
  let rows = list_members(sync)
  list.each(texts, fn(pair) {
    let #(user, text) = pair
    let assert Ok(row) = listed(rows, user)
      as { "member list has no row for " <> int.to_string(user) }
    assert at(row, ["cosmetics"]) == Ok(cosmetics_of(text))
      as { "member list lost cosmetics of " <> int.to_string(user) }
  })
  let _ = fake.drain(owner, 100)

  // GUILD_MEMBER_UPDATE: member 3 changes to the font and preset set; the
  // event, the stored member, a fresh GUILD_CREATE and the list row carry it.
  let user = 3
  let updated = font_and_preset_text(user)
  let want = cosmetics_of(updated)
  fixture.dispatch(
    handle,
    "GUILD_MEMBER_UPDATE",
    guild_member_update(found.id, updated),
  )
  let assert Ok(row) = await_list_row(owner, user, 5)
    as "no member list update after GUILD_MEMBER_UPDATE"
  assert at(row, ["cosmetics"]) == Ok(want)
  fixture.sync(handle)
  assert at(stored_member(handle, user), ["cosmetics"]) == Ok(want)
  let session = fake.start(user)
  let again = joined(session, handle)
  let assert Ok(in_create) = member_in(guild_create_value(again), user)
  assert at(in_create, ["cosmetics"]) == Ok(want)
  fake.stop(session)
  fake.stop(owner)
  fixture.stop(found)
}

pub fn guild_member_update_reaches_the_member_with_its_cosmetics_test() {
  use api <- guild_api.with_api
  let found =
    guild_from(flags_guild, [#("nameplate_flags", json.int(0))])
    |> with_cosmetic_members
  let handle = fixture.started(api, found)
  let user = 2
  let member = fake.start(user)
  let _ = joined(member, handle)
  let updated = font_and_preset_text(user)
  fixture.dispatch(
    handle,
    "GUILD_MEMBER_UPDATE",
    guild_member_update(found.id, updated),
  )
  let assert Some(got) = fake.await_event(member, "GUILD_MEMBER_UPDATE", 2000)
  assert at(got, ["cosmetics"]) == Ok(cosmetics_of(updated))
  // A flag taken off: the API sends the cosmetics without `flag`.
  let plain =
    member_text("flag_banners/member_with_subdivision_flag.json", user)
  let without_flag = without_cosmetic(plain, "flag")
  assert at(parse(plain), ["cosmetics", "flag"]) != Error(Nil)
  fixture.dispatch(
    handle,
    "GUILD_MEMBER_UPDATE",
    guild_member_update(found.id, without_flag),
  )
  let assert Some(cleared) =
    fake.await_event(member, "GUILD_MEMBER_UPDATE", 2000)
  assert at(cleared, ["cosmetics", "flag"]) == Error(Nil)
  fixture.sync(handle)
  assert at(stored_member(handle, user), ["cosmetics"])
    == Ok(cosmetics_of(without_flag))
  fake.stop(member)
  fixture.stop(found)
}

/// GUILD_MEMBER_UPDATE as the API sends it: the member with `guild_id`.
fn guild_member_update(guild: Int, member: String) -> Json {
  let assert Ok(fields) = raw_json.fields(raw_json.wrap(<<member:utf8>>))
  fields
  |> list.map(fn(pair) { #(pair.0, raw_json.to_json(pair.1)) })
  |> list.key_set("guild_id", json.string(int.to_string(guild)))
  |> json.object
}
