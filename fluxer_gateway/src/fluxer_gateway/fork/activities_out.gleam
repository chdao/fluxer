// SPDX-License-Identifier: AGPL-3.0-or-later

// Presence activities out, the presence side (spec §4.6, Out). When a user's
// presence publishes, it merges the activities its sessions set (the side
// table rows `activities_store` holds), keeps what viewers may see
// (`activities.visible`: nothing while the user shows offline or invisible,
// or when the profile is restricted), and stores that as the user's shown
// activities. Every presence object the presence process builds then reads
// them (`wire/2`), and they are part of the publish key, so a change of
// activities alone publishes and an unchanged one does not.
//
// Rows are forgotten when their session leaves the presence (`forget/2`).
// A row of a session the presence never lists (one that ended without the
// presence hearing of it) is pruned at a publish when it is older than the
// publish before: a session between Identify (which writes its row) and its
// connect to the presence keeps its row until it is listed.
//
// Node-local, like the store: a presence on another node than its sessions
// shows none (spec §4.6, differences from Erlang).

import fluxer_gateway/core/id.{type UserId}
import fluxer_gateway/core/presence.{type Status}
import fluxer_gateway/core/raw_json
import fluxer_gateway/core/session.{type SessionId}
import fluxer_gateway/fork/activities.{type Activities, SessionActivities}
import fluxer_gateway/fork/activities_store.{type Entry, Shown}
import fluxer_gateway/presence/display.{type Display, SessionState}
import fluxer_gateway/presence/sessions.{type Sessions}
import gleam/bit_array
import gleam/json.{type Json}
import gleam/list
import gleam/result

// The publish key of `presence/state` `publish`: its custom status key with
// the shown activities after it, or the key unchanged when none are shown
// (so a presence without activities, or one carried over from a node that
// had none, publishes exactly as upstream's). Computes and stores the shown
// activities.
pub fn publish_key(
  key: BitArray,
  user: Int,
  sessions: Sessions(monitor),
  invisible: Bool,
  restricted: Bool,
  shown: Display,
) -> BitArray {
  let found = publish(user, sessions, invisible, restricted, shown)
  case activities.is_empty(found) {
    True -> key
    False -> bit_array.concat([key, <<0>>, activities.to_bits(found)])
  }
}

// Merges the listed sessions' rows, keeps what viewers may see, stores it as
// the user's shown activities and prunes the rows of unlisted sessions. With
// no session left (the presence is about to stop) the shown row goes too.
pub fn publish(
  user: Int,
  sessions: Sessions(monitor),
  invisible: Bool,
  restricted: Bool,
  shown: Display,
) -> Activities {
  case id.user_id(user) {
    Error(_) -> activities.none()
    Ok(owner) -> {
      let listed =
        list.map(sessions.entries(sessions), fn(entry) {
          #(
            sessions.entry_id(entry),
            effective(sessions.entry_status(entry), invisible),
          )
        })
      let held = activities_store.rows(owner)
      let merged =
        list.filter_map(listed, fn(pair) {
          list.key_find(held, pair.0)
          |> result.map(fn(entry: Entry) {
            SessionActivities(
              status: pair.1,
              activities: entry.validated,
              seq: entry.seq,
            )
          })
        })
        |> activities.merge
      let status = display.status(display.external(shown))
      let visible = activities.visible(status, restricted, merged)
      prune(owner, held, listed)
      case listed {
        [] -> activities_store.forget_shown(owner)
        _ ->
          activities_store.put_shown(
            owner,
            Shown(activities: visible, mark: activities_store.next_seq()),
          )
      }
      visible
    }
  }
}

// `user_update`: a profile that is now restricted shows none from the event
// that carries the restriction on. Lifting it is a `publish`.
pub fn restrict(user: Int, restricted: Bool) -> Nil {
  case restricted, id.user_id(user) {
    True, Ok(owner) -> {
      let mark =
        activities_store.get_shown(owner)
        |> result.map(fn(held) { held.mark })
        |> result.unwrap(0)
      activities_store.put_shown(
        owner,
        Shown(activities: activities.none(), mark:),
      )
    }
    _, _ -> Nil
  }
}

// `presence/state` `removed`: the sessions that left the presence.
pub fn forget(user: Int, gone: List(SessionId)) -> Nil {
  case id.user_id(user) {
    Ok(owner) -> list.each(gone, activities_store.forget(owner, _))
    Error(_) -> Nil
  }
}

// The `activities` of a presence object `presence/event` builds for `user`
// shown as `shown`: the stored shown activities while it shows online, idle
// or dnd, `[]` otherwise.
pub fn wire(user: Int, shown: Display) -> BitArray {
  case presence.is_online(display.status(display.external(shown))) {
    True -> activities.to_bits(shown_of_int(user))
    False -> activities.to_bits(activities.none())
  }
}

// The `activities` key of the presence a session sends when it joins a guild
// (`session/guilds` `session_presence`): what the user's presence last
// showed on this node. The guild hides them again when the member is offline
// or restricted.
pub fn session_field(user: UserId) -> #(String, Json) {
  #("activities", raw_json.to_json(activities.to_raw(shown_of(user))))
}

fn shown_of_int(user: Int) -> Activities {
  case id.user_id(user) {
    Ok(owner) -> shown_of(owner)
    Error(_) -> activities.none()
  }
}

fn shown_of(user: UserId) -> Activities {
  activities_store.get_shown(user)
  |> result.map(fn(held) { held.activities })
  |> result.unwrap(activities.none())
}

// A session's status as the user's settings make it (invisible hides it).
fn effective(status: Status, invisible: Bool) -> Status {
  display.effective(SessionState(status:, afk: False, mobile: False), invisible).status
}

// Rows of sessions not listed, written before the previous publish.
fn prune(
  user: UserId,
  held: List(#(SessionId, Entry)),
  listed: List(#(SessionId, Status)),
) -> Nil {
  let before =
    activities_store.get_shown(user)
    |> result.map(fn(held) { held.mark })
    |> result.unwrap(0)
  list.each(held, fn(row) {
    let #(session, entry) = row
    case list.key_find(listed, session), entry.seq < before {
      Error(Nil), True -> activities_store.forget(user, session)
      _, _ -> Nil
    }
  })
}
