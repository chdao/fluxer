// SPDX-License-Identifier: AGPL-3.0-or-later

// The community tag a user wears (spec §4.5): `"tag": {"guild_id", "text",
// "badge"}` on partial users, presence users and member copies. The API sends
// it on partial users: `null` means none (or taken off); a user without the
// key means "keep what you hold" (the API could not read tags).
//
// Only the known keys go out, rebuilt here: `guild_id` and `text` (strings)
// and `badge` (`null`, or an object of `emoji_id`, `emoji_name`, `animated`).
// Anything else under `tag` is dropped, never forwarded raw. A user others
// receive never carries `"tag": null`: absent means none on a whole user. A
// restricted profile shows no tag.
//
// Hooks: `core/guild_create.gleam` `partial_fields` (READY `users`, from
// members, relationships and DM recipients); `presence/profile.gleam` (the
// `Tag` field of every presence user, `apply_update`); `guild/user_data.gleam`
// `refresh` (a member's stored user, from a message author or a presence's
// user).

import fluxer_gateway/core/raw_json.{type RawJson}
import gleam/dict.{type Dict}
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode.{type Decoder}
import gleam/json.{type Json}
import gleam/list
import gleam/option.{type Option, None, Some}
import gleam/result

pub type Tag {
  // No `tag` key, or a value that is not a tag.
  Absent
  // `"tag": null`.
  Off
  // A well-formed tag, rebuilt from its known keys.
  Worn(BitArray)
}

// What a member copy does when the incoming user has no `tag` key.
pub type WhenAbsent {
  // An API partial user (a message author): unchanged.
  KeepsHeld
  // A whole user (a presence's user): none.
  TakesOff
}

const badge_keys = ["emoji_id", "emoji_name", "animated"]

pub fn normalize(raw: RawJson) -> Tag {
  case raw_json.read(raw, decode.dynamic) {
    Ok(value) -> of_dynamic(value)
    Error(Nil) -> Absent
  }
}

pub fn of_dynamic(value: Dynamic) -> Tag {
  case decode.run(value, decode.optional(decode.dynamic)) {
    Ok(None) -> Off
    Ok(Some(_)) ->
      case decode.run(value, tag_decoder()) {
        Ok(tag) -> Worn(<<json.to_string(tag):utf8>>)
        Error(_) -> Absent
      }
    Error(_) -> Absent
  }
}

fn tag_decoder() -> Decoder(Json) {
  use guild_id <- decode.field("guild_id", decode.string)
  use text <- decode.field("text", decode.string)
  use badge <- decode.optional_field(
    "badge",
    json.null(),
    decode.optional(decode.dict(decode.string, decode.dynamic))
      |> decode.map(badge_json),
  )
  decode.success(
    json.object([
      #("guild_id", json.string(guild_id)),
      #("text", json.string(text)),
      #("badge", badge),
    ]),
  )
}

fn badge_json(found: Option(Dict(String, Dynamic))) -> Json {
  case found {
    None -> json.null()
    Some(fields) ->
      badge_keys
      |> list.filter_map(fn(key) {
        use value <- result.try(dict.get(fields, key))
        scalar(value) |> result.map(fn(encoded) { #(key, encoded) })
      })
      |> json.object
  }
}

fn scalar(value: Dynamic) -> Result(Json, Nil) {
  decode.run(
    value,
    decode.one_of(decode.string |> decode.map(json.string), [
      decode.bool |> decode.map(json.bool),
      decode.int |> decode.map(json.int),
      decode.optional(decode.failure(json.null(), "null"))
        |> decode.map(fn(_) { json.null() }),
    ]),
  )
  |> result.replace_error(Nil)
}

// `core/guild_create.gleam` `partial_fields`: the `tag` entry of a partial
// user, there only when a tag is worn and the profile is not restricted.
pub fn partial_field(
  fields: List(#(String, RawJson)),
  restricted: Bool,
) -> List(#(String, RawJson)) {
  case restricted, list.key_find(fields, "tag") {
    False, Ok(raw) ->
      case normalize(raw) {
        Worn(bytes) -> [#("tag", raw_json.wrap(bytes))]
        Absent | Off -> []
      }
    _, _ -> []
  }
}

// `presence/profile.gleam`: the stored value of the `Tag` field. `null` is
// kept (the update said "none"), but the wire leaves it out.
pub fn profile_field(bytes: BitArray) -> Result(BitArray, Nil) {
  case normalize(raw_json.wrap(bytes)) {
    Worn(tag) -> Ok(tag)
    Off -> Ok(off())
    Absent -> Error(Nil)
  }
}

pub fn off() -> BitArray {
  <<"null":utf8>>
}

// `presence/profile.gleam` `apply_update`: an update without the key keeps
// the held tag; an update saying `null` to a profile that holds no tag is no
// change. `Ok` carries the update's fields to rebuild it from; `Error(Nil)`
// keeps the update as it is.
pub fn keep_held(
  current: List(#(field, BitArray)),
  update: List(#(field, BitArray)),
  tag: field,
) -> Result(List(#(field, BitArray)), Nil) {
  case list.key_find(current, tag), list.key_find(update, tag) {
    Ok(held), Error(Nil) -> Ok([#(tag, held), ..update])
    Error(Nil), Ok(value) ->
      case value == off() {
        True -> Ok(list.filter(update, fn(pair) { pair.0 != tag }))
        False -> Error(Nil)
      }
    _, _ -> Error(Nil)
  }
}

// `guild/user_data.gleam` `refresh`: the user a member copy stores. A
// restricted profile, `null` and (for a whole user) a missing key take the
// tag off; a tag sets it, rebuilt; a missing key on an API partial user keeps
// the held one. The stored user never keeps `"tag": null`. Returns the user
// to store, its wire, and whether its tag differs from the held one.
pub fn member_user(
  current: Dynamic,
  incoming: Dynamic,
  incoming_wire: fn() -> RawJson,
  when_absent: WhenAbsent,
) -> #(Dynamic, fn() -> RawJson, Bool) {
  let held = worn(field(current, "tag"))
  let sent = case restricted(incoming) {
    True -> Off
    False -> field(incoming, "tag")
  }
  let target = case sent, when_absent {
    Worn(bytes), _ -> Some(bytes)
    Off, _ | Absent, TakesOff -> None
    Absent, KeepsHeld -> held
  }
  let changed = target != held
  let has_key =
    result.is_ok(decode.run(incoming, decode.at(["tag"], decode.dynamic)))
  case target, has_key {
    None, False -> #(incoming, incoming_wire, changed)
    _, _ -> {
      let wire = incoming_wire()
      let rebuilt = case target {
        Some(bytes) -> raw_json.with_field(wire, "tag", raw_json.wrap(bytes))
        None -> raw_json.without_field(wire, "tag")
      }
      let rebuilt = result.map(rebuilt, raw_json.flatten)
      case result.try(rebuilt, raw_json.read(_, decode.dynamic)), rebuilt {
        Ok(value), Ok(bytes) -> #(value, fn() { bytes }, changed)
        _, _ -> #(incoming, incoming_wire, changed)
      }
    }
  }
}

fn field(user: Dynamic, key: String) -> Tag {
  case decode.run(user, decode.at([key], decode.dynamic)) {
    Ok(value) -> of_dynamic(value)
    Error(_) -> Absent
  }
}

fn worn(tag: Tag) -> Option(BitArray) {
  case tag {
    Worn(bytes) -> Some(bytes)
    Absent | Off -> None
  }
}

fn restricted(user: Dynamic) -> Bool {
  decode.run(user, decode.at(["profile_restricted"], decode.bool))
  |> result.unwrap(False)
}
