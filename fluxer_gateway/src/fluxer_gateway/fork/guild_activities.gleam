// SPDX-License-Identifier: AGPL-3.0-or-later

// The guild side of presence activities (spec §4.6, Guild side). A guild's
// presence row (`guild/presence/row.gleam`) re-encodes a presence from its
// parts; these are the activities part. They are read off the presence's
// wire, which the presence process built with `activities.visible`, and read
// again as validated, so a `steam_app_id` never reaches a guild payload
// whatever the wire carried. A row shows none while the user shows offline or
// invisible, or when the profile is restricted, as for custom status.
//
// The bytes are canonical (`activities.gleam`), so a row compares them with
// byte equality: an activity-only change is a change of the row, of its
// display (reconcile) and of the member list (a resync).

import fluxer_gateway/core/json_tree
import fluxer_gateway/core/presence.{type Presence, type Status}
import fluxer_gateway/core/raw_json
import fluxer_gateway/fork/activities.{type Activities}
import gleam/json.{type Json}
import gleam/result

// The activities a row built from `source` shows. `status` is the row's
// visible status.
pub fn of_presence(
  source: Presence,
  status: Status,
  restricted: Bool,
) -> Activities {
  case presence.is_online(status), restricted {
    True, False ->
      raw_json.field(presence.wire(source), "activities")
      |> result.try(fn(found) {
        activities.parse_validated(json_tree.from_raw(found))
      })
      |> result.unwrap(activities.none())
    _, _ -> activities.none()
  }
}

// The activities part of a presence's display (reconcile compares it with a
// row's), without the owner's restriction, as for custom status.
pub fn presence_display(source: Presence, status: Status) -> BitArray {
  activities.to_bits(of_presence(source, status, False))
}

pub fn display(shown: Activities) -> BitArray {
  activities.to_bits(shown)
}

pub fn offline_display() -> BitArray {
  activities.to_bits(activities.none())
}

// The `activities` key of a guild presence object: `[]` when none.
pub fn field(shown: Activities) -> #(String, Json) {
  #("activities", raw_json.to_json(activities.to_raw(shown)))
}
