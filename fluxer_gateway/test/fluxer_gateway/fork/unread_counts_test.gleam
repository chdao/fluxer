// SPDX-License-Identifier: AGPL-3.0-or-later

// The fork's unread counts (spec §4.3): identify bit 30 (`UNREAD_COUNTS`)
// reaches the session RPC as `unread_counts_capable: true`, and the API's
// `unread_count` and `unread_through` read state keys reach READY untouched.

import fluxer_gateway/core/session.{IdentifyFlags}
import fluxer_gateway/gateway/identify
import gleam/bit_array
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/process
import gleam/json
import gleam/list
import gleam/string
import support/session_harness.{Frame} as h

const bit_30 = 1_073_741_824

const fixtures = "test/fixtures/fork/"

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)

fn read(name: String) -> String {
  let assert Ok(bytes) = read_file(fixtures <> name)
  let assert Ok(text) = bit_array.to_string(bytes)
  text
}

fn parse(text: String) -> Dynamic {
  let assert Ok(value) = json.parse(text, decode.dynamic)
  value
}

fn identify_flags(flags: Int) -> session.IdentifyFlags {
  let text =
    "{\"token\":\"abc\",\"properties\":{\"os\":\"linux\",\"browser\":\"\",\"device\":\"\"},\"flags\":"
    <> json.to_string(json.int(flags))
    <> "}"
  let assert Ok(Ok(request)) = json.parse(text, identify.decoder())
  request.flags
}

pub fn bit_30_sets_unread_counts_test() {
  assert identify_flags(bit_30)
    == IdentifyFlags(..session.no_flags(), unread_counts: True)
}

pub fn flags_14_do_not_test() {
  assert identify_flags(14).unread_counts == False
}

pub fn flags_14_or_bit_30_set_all_four_test() {
  assert identify_flags(14 + bit_30)
    == IdentifyFlags(
      debounce_message_reactions: True,
      channel_threads: True,
      guild_visits: True,
      stage_channels: False,
      unread_counts: True,
    )
}

/// Starts a session with `flags` against an API stub that records the
/// session RPC request, and answers what that request said about
/// `unread_counts_capable`.
fn session_request_capable(
  flags: session.IdentifyFlags,
) -> Result(Bool, List(decode.DecodeError)) {
  let user = h.unique_user()
  let requests = process.new_subject()
  let data = h.session_data(user, False, [])
  use <- h.with_api(fn(kind, body) {
    case kind {
      "session" -> {
        process.send(requests, body)
        h.ok_data(data)
      }
      _ -> h.ok_data(json.object([]))
    }
  })
  let socket = h.fake_socket()
  let assert Ok(ref) =
    h.start_session(
      session.Identify(..h.identify("tok-unread"), flags:),
      socket,
    )
  let assert Ok(Frame(_, "READY", _)) = h.await_event(socket, "READY", 8000)
  let assert Ok(body) = process.receive(requests, 1000)
  h.terminate(ref)
  decode.run(body, decode.at(["unread_counts_capable"], decode.bool))
}

pub fn session_rpc_carries_unread_counts_capable_test() {
  let on = IdentifyFlags(..session.no_flags(), unread_counts: True)
  assert session_request_capable(on) == Ok(True)
  let without = session_request_capable(session.no_flags())
  assert without != Ok(True)
  assert without != Ok(False)
}

/// A read state row whose `flags` a session without the threads capability
/// loses (upstream's `filter_read_states`): the unread keys stay.
const flagged_row =
  "{\"id\":\"1554245923565993990\",\"flags\":0,\"mention_count\":0,\"last_message_id\":\"1554250000000000005\",\"unread_count\":3,\"unread_through\":\"1554250000000000008\"}"

const flagged_row_unflagged =
  "{\"id\":\"1554245923565993990\",\"mention_count\":0,\"last_message_id\":\"1554250000000000005\",\"unread_count\":3,\"unread_through\":\"1554250000000000008\"}"

fn ready_read_states(flags: session.IdentifyFlags, rows: String) -> Dynamic {
  let user = h.unique_user()
  let reply =
    "{\"data\":{\"user\":"
    <> json.to_string(h.user_json(user, False))
    <> ",\"guilds\":[],\"read_states\":"
    <> rows
    <> "}}"
  use <- h.with_api(fn(kind, _body) {
    case kind {
      "session" -> h.Reply(200, reply)
      _ -> h.ok_data(json.object([]))
    }
  })
  let socket = h.fake_socket()
  let assert Ok(ref) =
    h.start_session(session.Identify(..h.identify("tok-reads"), flags:), socket)
  let assert Ok(Frame(_, "READY", payload)) =
    h.await_event(socket, "READY", 8000)
  h.terminate(ref)
  let assert Ok(read_states) =
    decode.run(payload, decode.at(["read_states"], decode.dynamic))
  read_states
}

/// The rows of a JSON array's text, without its brackets.
fn without_brackets(array: String) -> String {
  array |> string.trim |> string.drop_start(1) |> string.drop_end(1)
}

pub fn read_state_unread_keys_reach_ready_unchanged_test() {
  let fixture = read("ready_unread_counts_read_states.json")
  let unread = IdentifyFlags(..session.no_flags(), unread_counts: True)
  let threads = IdentifyFlags(..unread, channel_threads: True)
  list.each([session.no_flags(), unread, threads], fn(flags) {
    assert ready_read_states(flags, fixture) == parse(fixture)
  })
  let rows = "[" <> without_brackets(fixture) <> "," <> flagged_row <> "]"
  let expected =
    "[" <> without_brackets(fixture) <> "," <> flagged_row_unflagged <> "]"
  assert ready_read_states(unread, rows) == parse(expected)
  assert ready_read_states(threads, rows) == parse(rows)
}
