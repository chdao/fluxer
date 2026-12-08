// SPDX-License-Identifier: AGPL-3.0-or-later

// Presence activities in, through a real session process (spec §4.6, In): an
// op 3 or an Identify with activities is validated once through the
// `validate_activities` RPC (2 s deadline, no retry) and written to the side
// table before the session goes on. The API stub answers with the shared
// fixtures under packages/constants/fixtures/game_icons/.

import fluxer_gateway/core/id
import fluxer_gateway/core/json_tree.{type JsonTree, Array, Int, Object, String}
import fluxer_gateway/core/presence
import fluxer_gateway/core/raw_json
import fluxer_gateway/core/session.{type SessionRef}
import fluxer_gateway/fork/activities
import fluxer_gateway/fork/activities_store
import fluxer_gateway/gateway/codec
import gleam/bit_array
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/process.{type Subject}
import gleam/int
import gleam/json
import gleam/list
import gleam/option.{type Option, None, Some}
import support/session_harness.{Frame} as h

const game_icons_fixtures = "../packages/constants/fixtures/game_icons/"

const kind = "validate_activities"

pub fn changed_input_calls_validation_once_test() {
  let calls = process.new_subject()
  use user <- with_api(calls, answer_with_fixture)
  let ref = ready(user, None)
  send_op3(ref, request_activities())
  let assert [body] = bodies(calls)
  // The request is the shared fixture's, for this session's user. The user
  // id is compared apart, so no assertion message pairs it with the app id.
  let sent = json_tree.from_term(body)
  assert json_tree.field(sent, "user_id") == Ok(String(int.to_string(user)))
  assert canonical(without(sent, "user_id"))
    == canonical(without(request_fixture(), "user_id"))
  // What is stored is the API's answer: the icon, and no app id.
  let assert Ok(entry) = activities_store.get(ref.user, ref.id)
  assert entry.validated == response_activities()
  assert activities.to_bits(entry.input) == canonical(request_activities())
  h.terminate(ref)
}

pub fn identical_input_calls_no_validation_test() {
  let calls = process.new_subject()
  use user <- with_api(calls, answer_with_fixture)
  let ref = ready(user, None)
  send_op3(ref, request_activities())
  let assert Ok(first) = activities_store.get(ref.user, ref.id)
  send_op3(ref, request_activities())
  // Another status with the same activities is still the same input.
  send(
    ref,
    Object([#("status", String("dnd")), #("activities", request_activities())]),
  )
  assert list.length(bodies(calls)) == 1
  assert activities_store.get(ref.user, ref.id) == Ok(first)
  h.terminate(ref)
}

pub fn changed_app_id_is_a_changed_input_test() {
  let calls = process.new_subject()
  use user <- with_api(calls, answer_with_fixture)
  let ref = ready(user, None)
  send_op3(ref, request_activities())
  let assert Ok(first) = activities_store.get(ref.user, ref.id)
  send_op3(ref, Array([hades() |> with("steam_app_id", Int(1_145_361))]))
  assert list.length(bodies(calls)) == 2
  let assert Ok(second) = activities_store.get(ref.user, ref.id)
  assert second.seq > first.seq
  h.terminate(ref)
}

pub fn validation_error_stores_none_and_is_remembered_test() {
  let calls = process.new_subject()
  use user <- with_api(calls, fn() { h.Reply(400, "{\"code\":\"INVALID\"}") })
  let ref = ready(user, None)
  send_op3(ref, request_activities())
  let assert Ok(entry) = activities_store.get(ref.user, ref.id)
  assert activities.is_empty(entry.validated)
  assert activities.to_bits(entry.input) == canonical(request_activities())
  // The refused input is not asked again.
  send_op3(ref, request_activities())
  assert list.length(bodies(calls)) == 1
  assert activities_store.get(ref.user, ref.id) == Ok(entry)
  h.terminate(ref)
}

pub fn empty_list_needs_no_rpc_test() {
  let calls = process.new_subject()
  use user <- with_api(calls, answer_with_fixture)
  let ref = ready(user, None)
  send_op3(ref, Array([]))
  let assert Ok(cleared) = activities_store.get(ref.user, ref.id)
  assert activities.is_empty(cleared.input)
  assert activities.is_empty(cleared.validated)
  // Setting activities and then clearing them: one RPC, for the setting.
  send_op3(ref, request_activities())
  send_op3(ref, json_tree.Null)
  let assert Ok(entry) = activities_store.get(ref.user, ref.id)
  assert activities.is_empty(entry.validated)
  assert list.length(bodies(calls)) == 1
  h.terminate(ref)
}

pub fn identify_with_activities_is_validated_before_ready_test() {
  let calls = process.new_subject()
  use user <- with_api(calls, answer_with_fixture)
  let presence =
    Object([
      #("status", String("online")),
      #("activities", request_activities()),
    ])
  let ref = ready(user, Some(term(presence)))
  // The row is there when READY is: it was written before the session began.
  let assert Ok(entry) = activities_store.get(ref.user, ref.id)
  assert entry.validated == response_activities()
  assert list.length(bodies(calls)) == 1
  h.terminate(ref)
}

pub fn validation_respects_the_deadline_test() {
  let calls = process.new_subject()
  use user <- with_api(calls, fn() {
    process.sleep(6000)
    answer_with_fixture()
  })
  let ref = ready(user, None)
  let started = h.now_ms()
  send_op3(ref, request_activities())
  let waited = h.now_ms() - started
  assert waited >= 1900
  assert waited < 4000
  let assert Ok(entry) = activities_store.get(ref.user, ref.id)
  assert activities.is_empty(entry.validated)
  // The session goes on: it still answers a presence update.
  send(ref, Object([#("status", String("idle"))]))
  assert h.state_of(ref).status == presence.Idle
  h.terminate(ref)
}

// Helpers

// Runs `body` with a fresh user against an API stub that answers the session
// RPC for that user and `validate_activities` with `validate`, sending the
// request body of each `validate_activities` call to `calls`.
fn with_api(
  calls: Subject(Dynamic),
  validate: fn() -> h.Reply,
  body: fn(Int) -> a,
) -> a {
  let user = h.unique_user()
  use <- h.with_api(fn(called, request) {
    case called {
      "session" -> h.ok_data(h.session_data(user, False, []))
      _ if called == kind -> {
        process.send(calls, request)
        validate()
      }
      _ -> h.ok_data(json.object([]))
    }
  })
  body(user)
}

fn answer_with_fixture() -> h.Reply {
  let assert Ok(text) =
    bit_array.to_string(read(
      game_icons_fixtures <> "validate_activities_response.json",
    ))
  h.Reply(200, text)
}

// A session of `user` past READY, its Identify carrying `presence`.
fn ready(user: Int, presence: Option(Dynamic)) -> SessionRef {
  let socket = h.fake_socket()
  let assert Ok(ref) =
    h.start_session(
      session.Identify(..h.identify("tok-activities"), presence:),
      socket,
    )
  let assert Ok(Frame(_, "READY", _)) = h.await_event(socket, "READY", 8000)
  let assert True = id.user_id_to_int(ref.user) == user
  ref
}

// An op 3 with `activities`, through the codec as a socket would send it;
// returns once the session handled it.
fn send_op3(ref: SessionRef, value: JsonTree) -> Nil {
  send(ref, Object([#("status", String("online")), #("activities", value)]))
}

fn send(ref: SessionRef, frame: JsonTree) -> Nil {
  let assert Ok(normalized) = codec.presence(term(frame))
  session.send(ref, session.SocketOp(session.PresenceUpdate(normalized)))
  let _ = h.state_of(ref)
  Nil
}

fn bodies(calls: Subject(Dynamic)) -> List(Dynamic) {
  drain(calls, [])
}

fn drain(calls: Subject(Dynamic), acc: List(Dynamic)) -> List(Dynamic) {
  case process.receive(calls, 0) {
    Ok(body) -> drain(calls, [body, ..acc])
    Error(Nil) -> list.reverse(acc)
  }
}

fn request_fixture() -> JsonTree {
  json_tree.deep(read_tree(
    game_icons_fixtures <> "validate_activities_request.json",
  ))
}

// The fixture request's activities: Hades with its Steam app id.
fn request_activities() -> JsonTree {
  let assert Ok(found) = json_tree.field(request_fixture(), "activities")
  found
}

// What the fixture answer validates to: Hades with its icon and cover.
fn response_activities() -> activities.Activities {
  let fixture =
    read_tree(game_icons_fixtures <> "validate_activities_response.json")
  let assert Ok(data) = json_tree.field(fixture, "data")
  let assert Ok(found) = activities.parse_response(json_tree.to_raw(data))
  found
}

fn hades() -> JsonTree {
  Object([#("type", Int(0)), #("name", String("Hades"))])
}

fn with(tree: JsonTree, key: String, value: JsonTree) -> JsonTree {
  let assert Ok(changed) = json_tree.set(tree, key, value)
  changed
}

fn without(tree: JsonTree, key: String) -> JsonTree {
  let assert Ok(changed) = json_tree.remove(tree, key)
  changed
}

fn canonical(tree: JsonTree) -> BitArray {
  let assert Ok(found) = json_tree.canonical(tree)
  found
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
