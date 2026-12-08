// SPDX-License-Identifier: AGPL-3.0-or-later

// The session side of a row's life, called by the session manager's shard.
// Identify's `presence.activities` (spec §4.6, In), once the session RPC
// answered, are validated before the session starts, so READY and the first
// presence carry them; the row then lives as long as the session process on
// this node: it goes when the session goes (closed, crashed, killed or handed
// off), or at once when the session never started. Apart from
// `activities_store` because it needs the session seed, and the presence
// side (`activities_out`, which the presence modules import) must not.

import fluxer_gateway/core/session.{type SessionRef}
import fluxer_gateway/core/user
import fluxer_gateway/fork/activities_store
import fluxer_gateway/session/manager/registry
import fluxer_gateway/session/seed.{type Seed}
import gleam/dynamic.{type Dynamic}
import gleam/option.{type Option, None, Some}

pub fn at_identify(found: Seed, presence: Option(Dynamic)) -> Seed {
  case presence {
    Some(data) -> activities_store.op3(user.id(found.user), found.id, data)
    None -> Nil
  }
  found
}

// The shard's answer to an Identify is settled: unless its session now runs
// on this node (the launch failed, or the socket closed while the session
// RPC ran), the row Identify wrote goes.
pub fn unless_started(fetched: Result(Seed, error)) -> Nil {
  case fetched {
    Ok(found) ->
      case registry.lookup(session.session_id_to_string(found.id)) {
        Ok(_) -> Nil
        Error(Nil) -> activities_store.forget(user.id(found.user), found.id)
      }
    Error(_) -> Nil
  }
}

// The shard saw the session process go: its row goes with it.
pub fn ended(ref: SessionRef) -> Nil {
  activities_store.forget(ref.user, ref.id)
}
