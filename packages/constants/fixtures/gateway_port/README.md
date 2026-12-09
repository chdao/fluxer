# Gateway port cross-seam fixtures

The contract between the API and the fork's Gleam gateway (`.forgejo/specs/2026-12-08-gateway-gleam-port-design.md`
§5). Files here are read by tests on both sides of the seam, so that one side cannot change its half alone:

- the API vitest `fluxer_api/src/api/rpc/tests/GatewayPortContract.test.ts` (what the API answers and accepts);
- the gateway test `fluxer_gateway/test/fluxer_gateway/fork/scenario_end_to_end_test.gleam` (what the gateway sends,
  and what it makes of the API's answer), which feeds them to the gateway through its API stub.

## Files

- `session_answer_features.json`: the feature keys of the `session` RPC answer, per case. `cases[].limits` are the
  instance limits the API test sets (every rule, plus one rule matching everyone) before it asks; `cases[].answer` is
  exactly the API's `enabled_gateway_features` and `disabled_gateway_features` then (a key left out is absent from the
  answer); `cases[].gateway_features` is READY's list a gateway makes of that answer. The API never sends
  `gateway_features`, and READY never carries the two API keys.
  - `default`: the instance's default limits. READY lists the nine features (`preset_banners` last).
  - `game_icons_at_zero`: `feature_game_icons` at 0. The API names `game_icons` as disabled and READY leaves it out.
- `session_request_unread.json`: the keys a gateway puts on the `session` RPC request for a client that identified with
  bit 30 (`UNREAD_COUNTS`, Flaxative's `flags: 14 | (1 << 30)`). The gateway sends at least these (beside `token`,
  `version`, `ip` and upstream's keys); the API answers such a request with `unread_count` on its read states, and
  without the key with none. A client without bit 30 gets no `unread_counts_capable` key at all.

When the API gains a gateway feature, the case answers and lists change here, and both tests follow.
