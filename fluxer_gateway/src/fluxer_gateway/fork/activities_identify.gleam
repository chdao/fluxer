// SPDX-License-Identifier: AGPL-3.0-or-later

// Identify's `presence.activities` (spec §4.6, In), once the session RPC
// answered: validated before the session starts, so READY and the first
// presence carry them. Apart from `activities_store` because it needs the
// session seed, and the presence side (`activities_out`, which the presence
// modules import) must not.

import fluxer_gateway/core/user
import fluxer_gateway/fork/activities_store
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
