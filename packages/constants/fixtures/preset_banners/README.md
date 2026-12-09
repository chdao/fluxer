# Preset banner cross-seam fixtures

Files read by tests on both sides of a seam (preset name banners), so that one side cannot change its half alone. A
preset banner is not a picture: the server stores and sends only a short lower-case code from `PRESET_BANNER_CODES`
(`packages/constants/src/CosmeticsConstants.ts`), and every client draws the banner from a recipe it ships. The client
vendors these files byte for byte (as it does `../flag_banners/`), and every JSON file is parsed with its schema by
`packages/schema/src/domains/cosmetics/PresetBannerSchemas.test.ts` (`the_fixtures_parse_with_their_schemas`). The ids
are made up.

- `codes.json`: the list of codes, in order. Equals `PRESET_BANNER_CODES` (`codes_json_is_the_list`); the client
  checks its catalogue of recipes against it.
- `member_with_preset.json`: a `GuildMemberResponse` wearing only the preset `ocean` (no banner, no font: `cosmetics`
  is still sent). Read by the gateway eunit `fluxer_gateway/test/preset_banners_features_tests.erl`
  (`member_cosmetics_preset_key_passes_through`).
- `wear_request.json`, `wear_response.json`: the body and the answer of `PUT /guilds/{g}/members/@me/cosmetics`
  choosing an instance banner and the preset `ocean`. `cosmetics.nameplate` is exactly what it would be without the
  preset. Read by the gateway eunit (the response passes through as `member_with_preset.json` does).
- `my_guild_cosmetics.json`: a `MyGuildCosmeticsResponse` with `preset` and `preset_displayed` (and no flag: a member
  row holds at most one of the two).
- `discovery_features.json`: the cosmetics part of `/.well-known/fluxer`'s `features`, with `preset_banners`.
- `ready_gateway_features.json`: READY's `gateway_features` from a new gateway behind a new API (every opt-in the API
  names, `preset_banners` last). Read by the gateway eunit (`ready_matches_fixture`).
