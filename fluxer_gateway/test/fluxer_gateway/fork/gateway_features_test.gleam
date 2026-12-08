// SPDX-License-Identifier: AGPL-3.0-or-later

// READY's `gateway_features` (spec §4.2): the always-on names, then each
// opt-in name the API's session answer lists in `enabled_gateway_features`,
// in the gateway's order, less what `disabled_gateway_features` turns off.
// Neither API key reaches the client.

import fluxer_gateway/core/raw_json
import fluxer_gateway/core/session
import fluxer_gateway/fork/gateway_features
import fluxer_gateway/nif
import fluxer_gateway/session/ready.{Build}
import fluxer_gateway/session/seed
import gleam/dict
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/charlist.{type Charlist}
import gleam/json
import gleam/list
import gleam/option.{None, Some}
import gleam/string

const always_on = ["presence_activities", "member_cosmetics", "game_icons"]

pub fn always_on_in_order_test() {
  assert gateway_features.always_on() == always_on
  assert gateway_features.list([], []) == always_on
}

pub fn opt_in_needs_the_api_to_name_it_test() {
  list.each(gateway_features.opt_in(), fn(name) {
    assert !list.contains(gateway_features.list([], []), name)
    assert gateway_features.list([name], []) == list.append(always_on, [name])
  })
}

pub fn unknown_and_duplicate_names_add_nothing_test() {
  assert gateway_features.list(["voice_magic", "PRESET_BANNERS", ""], [])
    == always_on
  assert gateway_features.list(
      ["flag_banners", "flag_banners", "game_icons", "game_icons"],
      [],
    )
    == list.append(always_on, ["flag_banners"])
}

pub fn disabled_removes_always_on_and_opt_in_test() {
  assert gateway_features.list(["guild_tags", "flag_banners"], [
      "game_icons", "flag_banners",
    ])
    == ["presence_activities", "member_cosmetics", "guild_tags"]
  assert gateway_features.list(
      gateway_features.opt_in(),
      list.append(always_on, gateway_features.opt_in()),
    )
    == []
}

pub fn the_gateways_order_whatever_the_apis_test() {
  let everything = list.append(always_on, gateway_features.opt_in())
  assert gateway_features.list(list.reverse(gateway_features.opt_in()), [])
    == everything
  assert gateway_features.list(
      ["unread_counts", "personal_nameplates", "guild_tags"],
      [],
    )
    == list.append(always_on, [
      "personal_nameplates", "guild_tags", "unread_counts",
    ])
}

pub fn non_list_values_read_as_empty_test() {
  list.each(
    ["\"flag_banners\"", "{\"flag_banners\":true}", "7", "null"],
    fn(value) {
      let fields = [
        #("enabled_gateway_features", raw_json.wrap_string(value)),
        #("disabled_gateway_features", raw_json.wrap_string(value)),
      ]
      assert features_of(gateway_features.ready_fields(fields)) == always_on
    },
  )
  // A list keeps its strings and ignores anything else in it.
  let fields = [
    #(
      "enabled_gateway_features",
      raw_json.wrap_string("[1,null,\"guild_tags\",{}]"),
    ),
    #(
      "disabled_gateway_features",
      raw_json.wrap_string("[true,\"game_icons\"]"),
    ),
  ]
  assert features_of(gateway_features.ready_fields(fields))
    == ["presence_activities", "member_cosmetics", "guild_tags"]
}

pub fn preset_banners_is_the_last_opt_in_test() {
  assert list.last(gateway_features.opt_in()) == Ok("preset_banners")
  assert gateway_features.opt_in()
    == [
      "personal_nameplates", "flag_banners", "guild_tags",
      "nameplate_switches_external", "unread_counts", "preset_banners",
    ]
}

pub fn ready_fields_drops_the_api_keys_and_keeps_the_rest_test() {
  let fields = [
    #("read_states", raw_json.wrap_string("[]")),
    #("enabled_gateway_features", raw_json.wrap_string("[\"flag_banners\"]")),
    #("disabled_gateway_features", raw_json.wrap_string("[]")),
    #("gateway_features", raw_json.wrap_string("[\"from_the_api\"]")),
  ]
  let out = gateway_features.ready_fields(fields)
  assert list.map(out, fn(entry) { entry.0 })
    == ["read_states", "gateway_features"]
  assert features_of(out) == list.append(always_on, ["flag_banners"])
}

pub fn ready_never_carries_the_api_feature_keys_test() {
  list.each([False, True], fn(bot) {
    let answer =
      session_answer(
        bot,
        "[\"unread_counts\",\"personal_nameplates\",\"flag_banners\"]",
        "[\"flag_banners\",\"member_cosmetics\"]",
      )
    let fields = ready_payload(answer, bot)
    let keys = dict.keys(fields)
    assert !list.contains(keys, "enabled_gateway_features")
    assert !list.contains(keys, "disabled_gateway_features")
    assert ready_features(fields)
      == Ok([
        "presence_activities", "game_icons", "personal_nameplates",
        "unread_counts",
      ])
  })
}

pub fn ready_without_the_api_keys_still_lists_the_always_on_test() {
  list.each([False, True], fn(bot) {
    let fields = ready_payload(bare_answer(bot), bot)
    assert ready_features(fields) == Ok(always_on)
  })
}

pub fn ready_matches_every_shared_fixture_test() {
  let assert Ok(dir) = fixtures_dir()
  let found =
    wildcard(
      charlist.from_string("*/ready_gateway_features.json"),
      charlist.from_string(dir),
    )
    |> list.map(charlist.to_string)
    |> list.sort(string.compare)
  assert list.length(found) >= 3
  list.each(found, fn(path) {
    let assert Ok(bytes) = read_file(dir <> "/" <> path)
    let assert Ok(expected) =
      json.parse_bits(
        bytes,
        decode.at(["gateway_features"], decode.list(decode.string)),
      )
    // The API names its opt-ins in its own order, with an unknown name.
    let enabled =
      expected
      |> list.filter(fn(name) { !list.contains(always_on, name) })
      |> list.reverse
      |> list.append(["not_a_feature"])
    let answer =
      session_answer(
        False,
        json.to_string(json.array(enabled, json.string)),
        "[]",
      )
    assert ready_features(ready_payload(answer, False)) == Ok(expected)
  })
}

// The fork API's session answer: both feature keys at the top level.
fn session_answer(bot: Bool, enabled: String, disabled: String) -> BitArray {
  <<
    "{\"user\":":utf8,
    user(bot):utf8,
    ",\"enabled_gateway_features\":":utf8,
    enabled:utf8,
    ",\"disabled_gateway_features\":":utf8,
    disabled:utf8,
    ",\"read_states\":[]}":utf8,
  >>
}

// An API that knows nothing of gateway features.
fn bare_answer(bot: Bool) -> BitArray {
  <<"{\"user\":":utf8, user(bot):utf8, ",\"read_states\":[]}":utf8>>
}

fn user(bot: Bool) -> String {
  "{\"id\":\"123456789012345678\",\"username\":\"u\",\"bot\":"
  <> json.to_string(json.bool(bot))
  <> "}"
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
      case decode.run(value, decode.list(decode.string)) {
        Ok(names) -> Ok(names)
        Error(_) -> Error(Nil)
      }
    Error(Nil) -> Error(Nil)
  }
}

fn features_of(fields: List(#(String, raw_json.RawJson))) -> List(String) {
  let assert Ok(#(_, value)) =
    list.find(fields, fn(entry) { entry.0 == "gateway_features" })
  let assert Ok(names) = raw_json.read(value, decode.list(decode.string))
  names
}

// `packages/constants/fixtures`, found by walking up from the working
// directory (the gateway's root when tests run).
fn fixtures_dir() -> Result(String, Nil) {
  find_up(".", 8)
}

fn find_up(base: String, left: Int) -> Result(String, Nil) {
  let candidate = base <> "/packages/constants/fixtures"
  case is_dir(charlist.from_string(candidate)), left {
    True, _ -> Ok(candidate)
    False, 0 -> Error(Nil)
    False, _ -> find_up(base <> "/..", left - 1)
  }
}

@external(erlang, "filelib", "is_dir")
fn is_dir(path: Charlist) -> Bool

@external(erlang, "filelib", "wildcard")
fn wildcard(pattern: Charlist, cwd: Charlist) -> List(Charlist)

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)
