// SPDX-License-Identifier: AGPL-3.0-or-later

// READY's `gateway_features` (spec §4.2): the protocol features this gateway
// supports, so a client learns of an upgrade on reconnect. The API's session
// answer carries two internal keys, `enabled_gateway_features` (opt-ins it
// serves the routes for) and `disabled_gateway_features` (features its limits
// turn off for everyone on this instance). Neither key reaches the client.

import fluxer_gateway/core/raw_json.{type RawJson}
import gleam/dynamic/decode
import gleam/json
import gleam/list
import gleam/option.{None, Some}

const enabled_key = "enabled_gateway_features"

const disabled_key = "disabled_gateway_features"

// Always listed, unless the API disables them.
pub fn always_on() -> List(String) {
  ["presence_activities", "member_cosmetics", "game_icons"]
}

// Listed only when the API names them, because the API serves their routes:
// an older API sends no opt-in, so READY never advertises what it lacks.
// `preset_banners` stays last.
pub fn opt_in() -> List(String) {
  [
    "personal_nameplates", "flag_banners", "guild_tags",
    "nameplate_switches_external", "unread_counts", "preset_banners",
  ]
}

// The always-on names, then each opt-in name `enabled` lists, in the
// gateway's order, less every name `disabled` lists.
pub fn list(enabled: List(String), disabled: List(String)) -> List(String) {
  let opted_in = list.filter(opt_in(), list.contains(enabled, _))
  list.append(always_on(), opted_in)
  |> list.filter(fn(name) { !list.contains(disabled, name) })
}

// READY's fields from the API's: both internal keys removed and
// `gateway_features` appended (replacing one the API might send).
pub fn ready_fields(
  fields: List(#(String, RawJson)),
) -> List(#(String, RawJson)) {
  let features = list(names(fields, enabled_key), names(fields, disabled_key))
  fields
  |> list.filter(fn(entry) {
    !list.contains([enabled_key, disabled_key, "gateway_features"], entry.0)
  })
  |> list.append([
    #("gateway_features", raw_json.from_json(json.array(features, json.string))),
  ])
}

// The strings of the list under `key`; anything that is not a list reads as
// empty, and a list's non-string items are skipped.
fn names(fields: List(#(String, RawJson)), key: String) -> List(String) {
  let entry =
    decode.one_of(decode.map(decode.string, Some), [decode.success(None)])
  case list.key_find(fields, key) {
    Ok(value) ->
      case raw_json.read(value, decode.list(entry)) {
        Ok(items) -> option.values(items)
        Error(Nil) -> []
      }
    Error(Nil) -> []
  }
}
