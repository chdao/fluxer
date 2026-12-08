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
  // Task 3: the passive bypass for the fork's guild events.
  #(
    "src/fluxer_gateway/guild/sessions/passive.gleam",
    "use <- bool.guard(fork_events.passes_passive(event_name), Everyone)",
  ),
  #(
    "src/fluxer_gateway/guild/sessions/passive.gleam",
    "use <- bool.guard(fork_events.passes_passive(event_name), True)",
  ),
  // Task 4: identify bit 30 reaches the session RPC (spec §4.3).
  #("src/fluxer_gateway/core/session.gleam", "unread_counts: Bool,"),
  #(
    "src/fluxer_gateway/gateway/identify.gleam",
    "unread_counts: has_flag(flags, flag_unread_counts),",
  ),
  #(
    "src/fluxer_gateway/session/manager/shard.gleam",
    "|> add_flag(\"unread_counts_capable\", identify.flags.unread_counts)",
  ),
  #(
    "src/fluxer_gateway/core/guild_create.gleam",
    "|> list.append(user_tag.partial_field(fields, restricted))",
  ),
  #(
    "src/fluxer_gateway/guild/user_data.gleam",
    "user_tag.member_user(current, author, author_wire, when_absent)",
  ),
  #("src/fluxer_gateway/guild/user_data.gleam", "user_tag.KeepsHeld,"),
  #("src/fluxer_gateway/guild/user_data.gleam", "user_tag.TakesOff,"),
  #("src/fluxer_gateway/presence/profile.gleam", "  System,\n  Tag,\n"),
  #("src/fluxer_gateway/presence/profile.gleam", "Tag -> \"tag\""),
  #(
    "src/fluxer_gateway/presence/profile.gleam",
    "Tag -> json_tree.canonical(raw) |> result.try(user_tag.profile_field)",
  ),
  #(
    "src/fluxer_gateway/presence/profile.gleam",
    "|> list.key_set(Tag, user_tag.off())",
  ),
  #(
    "src/fluxer_gateway/presence/profile.gleam",
    "pair != #(Tag, user_tag.off())",
  ),
  #(
    "src/fluxer_gateway/presence/profile.gleam",
    "user_tag.keep_held(current.fields, update.fields, Tag)",
  ),
  // Task 8: activities in, the session side (spec §4.6).
  #(
    "src/fluxer_gateway/gateway/codec.gleam",
    "|> fork_activities.with_op3_field(data)",
  ),
  #(
    "src/fluxer_gateway/session/server.gleam",
    "activities_store.op3(state.user_id, state.id, data)",
  ),
  #(
    "src/fluxer_gateway/session/manager/shard.gleam",
    "|> result.map(activities_identify.at_identify(_, identify.presence))",
  ),
  #(
    "src/fluxer_gateway/app/application.gleam",
    "let _ = activities_store.ensure()",
  ),
  // Task 11: guild presence rows and member lists carry activities.
  #(
    "src/fluxer_gateway/guild/presence/row.gleam",
    "activities: fork_activities.Activities,",
  ),
  #("src/fluxer_gateway/guild/presence/row.gleam", "activities: BitArray,"),
  #(
    "src/fluxer_gateway/guild/presence/row.gleam",
    "activities: guild_activities.of_presence(",
  ),
  #(
    "src/fluxer_gateway/guild/presence/row.gleam",
    "activities: guild_activities.display(row.activities),",
  ),
  #(
    "src/fluxer_gateway/guild/presence/row.gleam",
    "activities: guild_activities.presence_display(source, status),",
  ),
  #(
    "src/fluxer_gateway/guild/presence/row.gleam",
    "activities: guild_activities.offline_display(),",
  ),
  #("src/fluxer_gateway/guild/presence/row.gleam", "wire: to_raw(row),"),
  #(
    "src/fluxer_gateway/guild/presence/row.gleam",
    "|| old.activities != new.activities",
  ),
  #(
    "src/fluxer_gateway/guild/presence/row.gleam",
    "guild_activities.field(row.activities),",
  ),
  // Task 10: activities out, the presence side (spec §4.6, Out).
  #("src/fluxer_gateway/presence/state.gleam", "fork_activities.publish_key("),
  #(
    "src/fluxer_gateway/presence/state.gleam",
    "fork_activities.forget(state.user, gone)",
  ),
  #(
    "src/fluxer_gateway/presence/state.gleam",
    "fork_activities.forget(state.user, done.removed)",
  ),
  #(
    "src/fluxer_gateway/presence/manager.gleam",
    "fork_activities.presence_ended(user, pid)",
  ),
  // A session's row lives as long as its session process on this node.
  #(
    "src/fluxer_gateway/session/manager/shard.gleam",
    "Error(Nil) -> {\n          activities_identify.unless_started(result)\n",
  ),
  #(
    "src/fluxer_gateway/session/manager/shard.gleam",
    "  activities_identify.unless_started(result)\n  process.send(pending.settled, Nil)\n",
  ),
  #(
    "src/fluxer_gateway/session/manager/shard.gleam",
    "registry.remove(ref)\n          activities_identify.ended(ref)\n",
  ),
  #(
    "src/fluxer_gateway/session/manager/shard.gleam",
    "let #(ref, pid) = row\n    activities_identify.ended(ref)\n",
  ),
  #(
    "src/fluxer_gateway/presence/state.gleam",
    "fork_activities.restrict(state.user, profile.restricted(change.profile))",
  ),
  #(
    "src/fluxer_gateway/presence/event.gleam",
    "fork_activities.wire(user, shown)",
  ),
  #("src/fluxer_gateway/presence/payload.gleam", "  activities: BitArray,\n"),
  #(
    "src/fluxer_gateway/presence/payload.gleam",
    "<<\"{\\\"activities\\\":\":utf8>>,",
  ),
  #(
    "src/fluxer_gateway/presence/payload.gleam",
    "\"{\\\"activities\\\":[],\\\"afk\\\":false,",
  ),
  #(
    "src/fluxer_gateway/session/guilds.gleam",
    "let fields = [fork_activities.session_field(state.user_id), ..fields]",
  ),
  // Task 9: the crash report filter is installed at start (spec §4.7).
  #("src/fluxer_gateway/app/application.gleam", "fork_redact.install()"),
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
