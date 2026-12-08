// SPDX-License-Identifier: AGPL-3.0-or-later

// Presence activities ("Playing <name>"), the pure rules (spec §4.6): the
// shape a client may send, the shape the API answers, the one list a user's
// sessions add up to, and what a presence object shows. Ports the Erlang
// fork's `presence_activities.erl` and `presence_activities_validation.erl`.
// The session side (op 3, Identify, the validation RPC and the store) is in
// `activities_store.gleam`.
//
// Only the shape is checked here. The name's normalisation and moderation,
// and the started_at window, are the API's (`validate_activities` RPC), as for
// custom status.
//
// Two parsers share the shape rules:
// - `parse_input` reads what a client sent. It keeps a valid `steam_app_id`
//   (so the input compare and the RPC see it) and never keeps an `icon`: only
//   the API may set one.
// - `parse_validated` reads the API's answer and what goes into a presence
//   object. It keeps a well-formed `icon` (`source: "steam"`, `hash` 16
//   lowercase hex, optional `cover` 16 lowercase hex) and never keeps
//   `steam_app_id`: the app id is not republished to viewers.
// A bad `steam_app_id` or `icon` drops that key only; the activity stands. A
// bad `cover` drops the cover only; the icon stands.
//
// A parsed list is held as its canonical JSON bytes (keys sorted), so two
// lists are equal exactly when their bytes are.

import fluxer_gateway/core/id.{type UserId}
import fluxer_gateway/core/json_tree.{type JsonTree}
import fluxer_gateway/core/presence.{type Status, Dnd, Idle, Online}
import fluxer_gateway/core/raw_json.{type RawJson}
import gleam/bit_array
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/json.{type Json}
import gleam/list
import gleam/option.{type Option, None, Some}
import gleam/order
import gleam/result

pub opaque type Activities {
  Activities(bytes: BitArray)
}

// One session's activities as the merge sees them: the status it shows, what
// it set, and when (a per-user sequence, larger is later).
pub type SessionActivities {
  SessionActivities(status: Status, activities: Activities, seq: Int)
}

type Mode {
  Input
  Validated
}

const playing = 0

const entries_max = 1

// The name limit is the API's: 1-128 UTF-16 code units after the custom
// status text normalisation. 128 code units are at most 384 UTF-8 bytes, so
// this guard only refuses names the API would refuse too.
const name_max_bytes = 384

const steam_app_id_max = 4_294_967_295

const hash_bytes = 16

pub fn type_playing() -> Int {
  playing
}

pub fn max_entries() -> Int {
  entries_max
}

// The API RPC that validates a session's activities.
pub fn rpc_kind() -> String {
  "validate_activities"
}

pub fn none() -> Activities {
  Activities(<<"[]":utf8>>)
}

pub fn is_empty(activities: Activities) -> Bool {
  activities == none()
}

pub fn to_bits(activities: Activities) -> BitArray {
  activities.bytes
}

pub fn to_raw(activities: Activities) -> RawJson {
  raw_json.wrap(activities.bytes)
}

// The value of an `activities` key as a client sent it. `null` and `[]`
// clear. Entries of a type other than playing (0) are dropped. Anything else
// without the shape is an error; callers treat that as a clear, so a refused
// activity never leaves an older one on display.
pub fn parse_input(value: JsonTree) -> Result(Activities, Nil) {
  parse(value, Input)
}

// The activities as the API validated them, or as stored for a presence
// object: the same shape rules, but `icon` is kept when well formed and
// `steam_app_id` is always dropped.
pub fn parse_validated(value: JsonTree) -> Result(Activities, Nil) {
  parse(value, Validated)
}

// The activities others see for a user: those of the session that set its
// activities most recently, among the sessions showing online, idle or dnd.
// An invisible or offline session (one waiting to resume, say) contributes
// none. Equal sequences resolve by the bytes, so the order of the list never
// matters.
pub fn merge(sessions: List(SessionActivities)) -> Activities {
  sessions
  |> list.filter(fn(session) {
    counts(session.status) && !is_empty(session.activities)
  })
  |> list.fold(None, fn(best, session) {
    case best {
      None -> Some(session)
      Some(found) ->
        case later(session, found) {
          True -> Some(session)
          False -> best
        }
    }
  })
  |> option.map(fn(session) { session.activities })
  |> option.unwrap(none())
}

// What goes into a presence object: nothing while the user shows offline or
// invisible, or when the profile is restricted. The list is read again with
// `parse_validated`, so an `icon` the API set is shown and a `steam_app_id`
// never is, whatever the caller passed.
pub fn visible(
  status: Status,
  profile_restricted: Bool,
  activities: Activities,
) -> Activities {
  case counts(status), profile_restricted {
    True, False ->
      parse_validated(json_tree.from_raw(to_raw(activities)))
      |> result.unwrap(none())
    _, _ -> none()
  }
}

// The fields of a `validate_activities` request after its `type`, for
// `api/client.call_raw(rpc_kind(), ...)`. It carries the client's
// `steam_app_id`; the API answers with the `icon` it stores.
pub fn request_json(
  user: UserId,
  activities: Activities,
) -> List(#(String, Json)) {
  [
    #("user_id", id.json(id.user_id_to_int(user))),
    #("activities", raw_json.to_json(to_raw(activities))),
  ]
}

// The `data` of the API's answer: its `activities`, read as validated.
pub fn parse_response(data: RawJson) -> Result(Activities, Nil) {
  json_tree.from_raw(data)
  |> json_tree.fields
  |> result.try(list.key_find(_, "activities"))
  |> result.try(parse_validated)
}

// The `activities` key of an op 3 presence update, for `gateway/codec`
// `presence/1`: absent stays absent, a value is read with `parse_input` and
// passed on as its canonical list, and a value without the shape becomes `[]`
// (a clear) while the rest of the update still applies.
pub fn with_op3_field(
  fields: List(#(Dynamic, Dynamic)),
  data: Dynamic,
) -> List(#(Dynamic, Dynamic)) {
  case decode.run(data, decode.at(["activities"], decode.dynamic)) {
    Error(_) -> fields
    Ok(value) -> {
      let parsed =
        parse_input(json_tree.from_term(value)) |> result.unwrap(none())
      [#(dynamic.string("activities"), to_term(parsed)), ..fields]
    }
  }
}

// The activities as a decoded JSON term, the shape an op 3 frame arrives in.
fn to_term(activities: Activities) -> Dynamic {
  json.parse_bits(activities.bytes, decode.dynamic)
  |> result.unwrap(dynamic.list([]))
}

fn counts(status: Status) -> Bool {
  case status {
    Online | Idle | Dnd -> True
    _ -> False
  }
}

fn later(a: SessionActivities, b: SessionActivities) -> Bool {
  a.seq > b.seq
  || a.seq == b.seq
  && bit_array.compare(a.activities.bytes, b.activities.bytes) == order.Gt
}

fn parse(value: JsonTree, mode: Mode) -> Result(Activities, Nil) {
  use expanded <- result.try(json_tree.expand(value))
  case expanded {
    json_tree.Null -> Ok(none())
    json_tree.Array(items) ->
      case list.length(items) <= entries_max {
        True -> {
          use kept <- result.try(list.try_map(items, parse_entry(_, mode)))
          json_tree.Array(option.values(kept))
          |> json_tree.canonical
          |> result.map(Activities)
        }
        False -> Error(Nil)
      }
    _ -> Error(Nil)
  }
}

// `Ok(None)` drops the entry (a type this gateway does not show).
fn parse_entry(entry: JsonTree, mode: Mode) -> Result(Option(JsonTree), Nil) {
  use fields <- result.try(json_tree.fields(entry))
  use kind <- result.try(int_field(fields, "type"))
  case kind == playing, kind > 0 {
    True, _ -> parse_playing(fields, mode) |> result.map(Some)
    False, True -> Ok(None)
    False, False -> Error(Nil)
  }
}

fn parse_playing(
  fields: List(#(String, JsonTree)),
  mode: Mode,
) -> Result(JsonTree, Nil) {
  use name <- result.try(string_field(fields, "name"))
  let size = bit_array.byte_size(bit_array.from_string(name))
  use <- guard(size > 0 && size <= name_max_bytes)
  use started_at <- result.try(started_at(fields))
  let base = [
    #("type", json_tree.Int(playing)),
    #("name", json_tree.String(name)),
  ]
  let timed = case started_at {
    Some(at) -> [#("started_at", json_tree.Int(at)), ..base]
    None -> base
  }
  Ok(json_tree.Object(list.append(timed, extra(fields, mode))))
}

fn started_at(fields: List(#(String, JsonTree))) -> Result(Option(Int), Nil) {
  case list.key_find(fields, "started_at") {
    Error(Nil) -> Ok(None)
    Ok(found) ->
      case json_tree.expand(found) {
        Ok(json_tree.Null) -> Ok(None)
        Ok(json_tree.Int(at)) if at >= 0 -> Ok(Some(at))
        _ -> Error(Nil)
      }
  }
}

// The one optional key each mode keeps: a client's `steam_app_id`, the API's
// `icon`.
fn extra(
  fields: List(#(String, JsonTree)),
  mode: Mode,
) -> List(#(String, JsonTree)) {
  case mode {
    Input ->
      case int_field(fields, "steam_app_id") {
        Ok(app_id) if app_id >= 1 && app_id <= steam_app_id_max -> [
          #("steam_app_id", json_tree.Int(app_id)),
        ]
        _ -> []
      }
    Validated ->
      case list.key_find(fields, "icon") |> result.try(checked_icon) {
        Ok(icon) -> [#("icon", icon)]
        Error(Nil) -> []
      }
  }
}

// `source` and `hash`, and optionally `cover`. The icon goes out rebuilt
// from the checked members only, so nothing unchecked from the API reaches
// viewers. A malformed `cover` is left out and the icon kept; any other
// member makes the whole icon invalid, so an icon with a member this gateway
// does not know is never shown half-checked.
fn checked_icon(value: JsonTree) -> Result(JsonTree, Nil) {
  use fields <- result.try(json_tree.fields(value))
  use <- guard(
    list.all(fields, fn(pair) {
      pair.0 == "source" || pair.0 == "hash" || pair.0 == "cover"
    }),
  )
  use source <- result.try(string_field(fields, "source"))
  use hash <- result.try(string_field(fields, "hash"))
  use <- guard(source == "steam" && valid_hash(hash))
  let icon = [
    #("source", json_tree.String("steam")),
    #("hash", json_tree.String(hash)),
  ]
  case string_field(fields, "cover") {
    Ok(cover) ->
      case valid_hash(cover) {
        True ->
          Ok(json_tree.Object([#("cover", json_tree.String(cover)), ..icon]))
        False -> Ok(json_tree.Object(icon))
      }
    Error(Nil) -> Ok(json_tree.Object(icon))
  }
}

fn valid_hash(text: String) -> Bool {
  let bytes = bit_array.from_string(text)
  bit_array.byte_size(bytes) == hash_bytes && lowercase_hex(bytes)
}

fn lowercase_hex(bytes: BitArray) -> Bool {
  case bytes {
    <<>> -> True
    <<c, rest:bytes>> if c >= 0x30 && c <= 0x39 -> lowercase_hex(rest)
    <<c, rest:bytes>> if c >= 0x61 && c <= 0x66 -> lowercase_hex(rest)
    _ -> False
  }
}

fn int_field(
  fields: List(#(String, JsonTree)),
  key: String,
) -> Result(Int, Nil) {
  list.key_find(fields, key) |> result.try(json_tree.int)
}

fn string_field(
  fields: List(#(String, JsonTree)),
  key: String,
) -> Result(String, Nil) {
  list.key_find(fields, key) |> result.try(json_tree.string)
}

fn guard(condition: Bool, next: fn() -> Result(a, Nil)) -> Result(a, Nil) {
  case condition {
    True -> next()
    False -> Error(Nil)
  }
}
