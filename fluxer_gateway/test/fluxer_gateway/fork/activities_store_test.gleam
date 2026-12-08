// SPDX-License-Identifier: AGPL-3.0-or-later

// Presence activities in, the parts without a session (spec §4.6, In): the op
// 3 cases of the Erlang fork's `presence_activities_tests.erl` (under their
// Erlang names) against `gateway/codec` `presence/1`, and the side table.

import fluxer_gateway/core/id
import fluxer_gateway/core/json_tree.{type JsonTree, Array, Int, Object, String}
import fluxer_gateway/core/session
import fluxer_gateway/fork/activities
import fluxer_gateway/fork/activities_store.{Entry}
import fluxer_gateway/gateway/codec
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/int
import gleam/json
import gleam/list
import gleam/result

const started_at = 1_763_700_000_000

const hash = "3f9c0a7d12e4b8a6"

// op 3 parsing in the gateway codec

pub fn op3_keeps_valid_activities_test() {
  let data =
    op3(Object([#("status", String("online")), #("activities", hades())]))
  assert activities_of(data) == Ok(canonical(hades()))
}

pub fn op3_without_activities_has_no_key_test() {
  let data = op3(Object([#("status", String("idle"))]))
  assert activities_of(data) == Error(Nil)
}

pub fn op3_null_activities_clear_test() {
  let data =
    op3(
      Object([#("status", String("online")), #("activities", json_tree.Null)]),
    )
  assert activities_of(data) == Ok(<<"[]">>)
}

pub fn op3_invalid_activities_clear_only_that_field_test() {
  let data =
    op3(
      Object([
        #("status", String("dnd")),
        #("afk", json_tree.Bool(True)),
        #("activities", String("Hades")),
        #("custom_status", json_tree.Null),
      ]),
    )
  assert activities_of(data) == Ok(<<"[]">>)
  assert decode.run(data, decode.at(["status"], decode.string)) == Ok("dnd")
  assert decode.run(data, decode.at(["afk"], decode.bool)) == Ok(True)
  assert decode.run(data, decode.at(["custom_status"], decode.dynamic))
    |> result.map(json_tree.from_term)
    == Ok(json_tree.Null)
}

pub fn op3_drops_client_icon_keeps_app_id_test() {
  let sent =
    Array([
      playing("Hades")
      |> with("steam_app_id", Int(1_145_360))
      |> with(
        "icon",
        Object([#("source", String("steam")), #("hash", String(hash))]),
      ),
    ])
  let data = op3(Object([#("status", String("online")), #("activities", sent)]))
  let expected =
    Array([playing("Hades") |> with("steam_app_id", Int(1_145_360))])
  assert activities_of(data) == Ok(canonical(expected))
}

// The side table

pub fn put_get_and_forget_one_session_row_test() {
  let user = unique_user()
  let session = session.new_session_id()
  assert activities_store.get(user, session) == Error(Nil)
  let entry =
    Entry(input: parsed(hades()), validated: activities.none(), seq: 7)
  activities_store.put(user, session, entry)
  assert activities_store.get(user, session) == Ok(entry)
  activities_store.forget(user, session)
  assert activities_store.get(user, session) == Error(Nil)
}

pub fn rows_lists_only_that_users_sessions_test() {
  let user = unique_user()
  let other = unique_user()
  let first = session.new_session_id()
  let second = session.new_session_id()
  let entry = Entry(input: parsed(hades()), validated: parsed(hades()), seq: 1)
  activities_store.put(user, first, entry)
  activities_store.put(user, second, Entry(..entry, seq: 2))
  activities_store.put(other, first, Entry(..entry, seq: 3))
  let found =
    activities_store.rows(user)
    |> list.map(fn(row) {
      #(session.session_id_to_string(row.0), { row.1 }.seq)
    })
    |> list.sort(fn(a, b) { int.compare(a.1, b.1) })
  assert found
    == [
      #(session.session_id_to_string(first), 1),
      #(session.session_id_to_string(second), 2),
    ]
  activities_store.forget(user, first)
  activities_store.forget(user, second)
  activities_store.forget(other, first)
  assert activities_store.rows(user) == []
}

pub fn sequence_increases_test() {
  let a = activities_store.next_seq()
  let b = activities_store.next_seq()
  assert b > a
}

// Helpers

fn op3(tree: JsonTree) -> Dynamic {
  let assert Ok(value) =
    json.parse(json.to_string(json_tree.to_json(tree)), decode.dynamic)
  let assert Ok(normalized) = codec.presence(value)
  normalized
}

// The canonical bytes of the op 3's `activities` after the codec, or
// `Error(Nil)` when the key is absent.
fn activities_of(data: Dynamic) -> Result(BitArray, Nil) {
  decode.run(data, decode.at(["activities"], decode.dynamic))
  |> result.replace_error(Nil)
  |> result.try(fn(value) { json_tree.canonical(json_tree.from_term(value)) })
}

fn hades() -> JsonTree {
  Array([playing("Hades")])
}

fn playing(name: String) -> JsonTree {
  Object([
    #("type", Int(0)),
    #("name", String(name)),
    #("started_at", Int(started_at)),
  ])
}

fn with(tree: JsonTree, key: String, value: JsonTree) -> JsonTree {
  let assert Ok(changed) = json_tree.set(tree, key, value)
  changed
}

fn canonical(tree: JsonTree) -> BitArray {
  let assert Ok(found) = json_tree.canonical(tree)
  found
}

fn parsed(tree: JsonTree) -> activities.Activities {
  let assert Ok(found) = activities.parse_input(tree)
  found
}

fn unique_user() -> id.UserId {
  let assert Ok(found) =
    id.user_id(100_000_000_000_000_000 + int.random(800_000_000_000_000_000))
  found
}
