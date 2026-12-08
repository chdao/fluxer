// SPDX-License-Identifier: AGPL-3.0-or-later

// The inventory of the fork's hooks in upstream files (spec §7). Each entry
// is a file and a text that must occur in it: the one-line call into
// `fluxer_gateway/fork/`. An upstream sync that drops or rewrites a hook
// fails here instead of silently losing the feature. Every task that adds a
// hook adds its line in the same commit.

import gleam/bit_array
import gleam/dynamic.{type Dynamic}
import gleam/list
import gleam/string

const hooks: List(#(String, String)) = [
  #("src/fluxer_gateway/session/seed.gleam", "|> gateway_features.ready_fields"),
]

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)

fn missing(hook: #(String, String)) -> Bool {
  case read_file(hook.0) {
    Ok(bytes) ->
      case bit_array.to_string(bytes) {
        Ok(text) -> !string.contains(text, hook.1)
        Error(Nil) -> True
      }
    Error(_) -> True
  }
}

pub fn every_fork_hook_is_still_called_from_upstream_code_test() {
  assert list.filter(hooks, missing) == []
}
