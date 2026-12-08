// SPDX-License-Identifier: AGPL-3.0-or-later

// Keeps Steam app ids out of crash reports (spec §4.7). The rules live in
// `fluxer_gateway_fork_redact.erl`: a logger primary filter is called with
// raw logger events, so it is written against them in Erlang. This module is
// the Gleam face the application start and the tests use.

import gleam/dynamic.{type Dynamic}
import gleam/erlang/atom.{type Atom}

// Adds the primary logger filter. Idempotent: installing again is a no-op.
@external(erlang, "fluxer_gateway_fork_redact", "install")
pub fn install() -> Nil

// The filter's logger id, `presence_crash_report_redaction` (as the Erlang
// gateway named it).
@external(erlang, "fluxer_gateway_fork_redact", "filter_id")
pub fn filter_id() -> Atom

// The filter itself: a logger event in, the event to log out. Never throws.
@external(erlang, "fluxer_gateway_fork_redact", "filter")
pub fn filter(event: Dynamic, argument: Dynamic) -> Dynamic

// The redaction applied to any term: `activities` values become
// `{redacted, Count}` and `steam_app_id` values become `redacted`, under a map
// key or as a 2-tuple pair (a `List(#(String, a))`, a `json_tree.Object`
// entry), and a binary, iolist or charlist containing `steam_app_id` is
// replaced whole.
@external(erlang, "fluxer_gateway_fork_redact", "redact")
pub fn redact(term: Dynamic) -> Dynamic
