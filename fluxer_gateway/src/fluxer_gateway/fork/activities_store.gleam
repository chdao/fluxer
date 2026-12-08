// SPDX-License-Identifier: AGPL-3.0-or-later

// Presence activities, the session side (spec §4.6, In): what each session
// set, as validated by the API, kept in one node-local ETS table. The session
// process writes its own row (op 3, and Identify before READY); the presence
// process reads the rows of its sessions when it publishes (Task 10).
//
// A row is `#(#(user, session), input, validated, seq)`: the input as the
// client sent it (with its `steam_app_id`, so a changed app id is a changed
// input), the activities the API answered (with the `icon`, never the app
// id), and a node-wide sequence (larger is set later). Unchanged input costs
// no RPC; input the API refuses, or a validation that fails or passes its
// deadline, stores none and is remembered, so it is not asked again.
//
// Activities do not cross nodes: a session moved to another node has no row
// there until its client's next op 3 (spec §4.6, differences from Erlang).

import fluxer_gateway/api/client as api
import fluxer_gateway/core/clock
import fluxer_gateway/core/id.{type UserId}
import fluxer_gateway/core/json_tree
import fluxer_gateway/core/raw_json
import fluxer_gateway/core/session.{type SessionId}
import fluxer_gateway/core/user
import fluxer_gateway/fork/activities.{type Activities}
import fluxer_gateway/session/seed.{type Seed}
import fluxer_gateway/util/table.{type Table}
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/atom
import gleam/list
import gleam/option.{type Option, None, Some}
import gleam/result

// The validation RPC's deadline, with no retry (plan, decision 5). The
// session process waits for it.
const validation_deadline_ms = 2000

pub type Entry {
  Entry(input: Activities, validated: Activities, seq: Int)
}

type Row =
  #(#(UserId, SessionId), Activities, Activities, Int)

type Modifier {
  Monotonic
  Positive
}

@external(erlang, "erlang", "unique_integer")
fn unique_integer(modifiers: List(Modifier)) -> Int

fn store() -> Table {
  table.named("fluxer_gateway_fork_activities")
}

// Creates the table when it does not exist yet. Called at application start;
// writes call it too, so a write never finds no table.
pub fn ensure() -> Bool {
  table.ensure_public(store())
}

pub fn put(user: UserId, session: SessionId, entry: Entry) -> Nil {
  case ensure() {
    True -> {
      let row: Row = #(
        #(user, session),
        entry.input,
        entry.validated,
        entry.seq,
      )
      table.insert(store(), row)
    }
    False -> Nil
  }
}

pub fn get(user: UserId, session: SessionId) -> Result(Entry, Nil) {
  let rows: List(Row) = table.lookup(store(), #(user, session))
  case rows {
    [#(_, input, validated, seq), ..] -> Ok(Entry(input:, validated:, seq:))
    [] -> Error(Nil)
  }
}

// Every session row of one user, in no particular order.
pub fn rows(user: UserId) -> List(#(SessionId, Entry)) {
  let any = atom.create("_")
  let spec = [
    #(#(#(user, atom.create("$1")), any, any, any), [], [atom.create("$_")]),
  ]
  let found: List(Row) = table.select(store(), spec)
  list.map(found, fn(row) {
    let #(#(_, session), input, validated, seq) = row
    #(session, Entry(input:, validated:, seq:))
  })
}

pub fn forget(user: UserId, session: SessionId) -> Nil {
  table.delete(store(), #(user, session))
}

// The next sequence: node-wide, increasing.
pub fn next_seq() -> Int {
  unique_integer([Monotonic, Positive])
}

// An op 3 presence update, as `gateway/codec` `presence/1` normalised it.
// Without an `activities` key nothing changes. Called by the session process
// before it pushes the update to its presence.
pub fn op3(user: UserId, session: SessionId, data: Dynamic) -> Nil {
  case decode.run(data, decode.at(["activities"], decode.dynamic)) {
    Ok(value) -> set(user, session, value)
    Error(_) -> Nil
  }
}

// Identify's `presence.activities`, once the session RPC answered: validated
// before the session starts, so READY and the first presence carry them.
pub fn at_identify(found: Seed, presence: Option(Dynamic)) -> Seed {
  case presence {
    Some(data) -> op3(user.id(found.user), found.id, data)
    None -> Nil
  }
  found
}

// Stores what `value` (an `activities` value as a client sent it) validates
// to. A value without the shape clears, as op 3 does.
pub fn set(user: UserId, session: SessionId, value: Dynamic) -> Nil {
  let input =
    activities.parse_input(json_tree.from_term(value))
    |> result.unwrap(activities.none())
  case get(user, session) {
    Ok(held) if held.input == input -> Nil
    _ ->
      put(
        user,
        session,
        Entry(input:, validated: validate(user, input), seq: next_seq()),
      )
  }
}

fn validate(user: UserId, input: Activities) -> Activities {
  case activities.is_empty(input) {
    True -> activities.none()
    False ->
      api.call_raw(
        activities.rpc_kind(),
        activities.request_json(user, input),
        clock.deadline_in(validation_deadline_ms),
      )
      |> result.replace_error(Nil)
      |> result.try(fn(data) { activities.parse_response(raw_json.wrap(data)) })
      |> result.unwrap(activities.none())
  }
}
