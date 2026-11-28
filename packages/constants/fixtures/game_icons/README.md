# Game icon cross-seam fixtures

Files read by tests on both sides of a seam, so that one side cannot change its half alone:

- `validate_activities_request.json` and `validate_activities_response.json`: the `validate_activities`
  RPC between the gateway and the API. Read by the gateway eunit `fluxer_gateway/test/game_icons_rpc_fixture_tests.erl`
  (the request it builds from the fixture's activities, and how it reads the answer) and by the API vitest
  `fluxer_api/src/api/user/tests/PresenceActivitiesGameIcons.test.ts` (the answer it gives to the request). The
  request's `user_id` is a placeholder the API test replaces with a real account; the answer's `hash` and `cover` are the
  stored row the API test writes first.
- `storage_key.txt`: the storage key of a game icon blob. Read by the API vitest
  `fluxer_api/src/api/game_icons/tests/GameIconStorageKey.test.ts` (the key `gameIconStorageKey` writes) and by
  the media proxy's `asset_path.rs` tests (the key it reads for `/game-icons/steam/<hash>.webp`).
