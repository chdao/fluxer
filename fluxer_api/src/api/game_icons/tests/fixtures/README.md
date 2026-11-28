# Steam GetItems fixtures

**Recorded** answers of Steam's public `IStoreBrowseService/GetItems/v1` endpoint (no key, the request
`buildLookupUrl` makes: `data_request.include_assets`, `language: english`, `country_code: US`), recorded on
2026-11-28 by the orchestrating session, outside the test suite. The bodies are kept byte for byte as Steam sent
them: nothing is trimmed. No test or script may request Steam: tests answer from these files.

- `steam_getitems_1145360.json`: Hades (1145360). `store_items[0]` has `id` and `appid` both 1145360,
  `success: 1`, `visible: true` and `assets.community_icon` (40 lowercase hex).
- `steam_getitems_1.json` and `steam_getitems_4000000001.json`: ids Steam does not know. The item is
  `{"item_type": 0, "id": <the asked id>, "success": 15, "visible": false, "name": "", "appid": 0, …}`: `appid`
  is 0, so the fetcher matches the item by `id` and reads `success` before it compares `appid`.

All three came with `content-type: application/json; charset=UTF-8` (`RECORDED_STEAM_CONTENT_TYPE` in
`FakeSteam.ts`), status 200, `x-eresult: 1` and `cache-control: public, max-age=120`.

- `steam_getitems_730.json`: Counter-Strike 2 (730), the same request, recorded for game covers
  (charles/fluxer-native#1523). Several of its assets sit under a 40-hex directory (`main_capsule`, `header`, …),
  but its `library_capsule` is a bare `library_600x900.jpg`, as it is in every recorded answer.

Recorded pictures (byte for byte, as Steam's image host served them; recorded by the orchestrating session):

- `steam_library_capsule_1145360.jpg` and `steam_library_capsule_730.jpg`: the `library_capsule` of Hades and
  Counter-Strike 2 from `shared.fastly.steamstatic.com/store_item_assets/steam/apps/<app id>/library_600x900.jpg`.
  Both are baseline JPEGs of **300x450**, not the 600x900 the name says (Steam's 600x900 is `library_capsule_2x`);
  the fetcher accepts both sizes (`GAME_COVER_SOURCE_SIZES`).

Other answers (invisible, hostile, oversize, …) are mutations of these made in the tests.

What the fetcher makes of an answer (spec §6.2, amended 2026-11-28): `none` only for a well-formed answer, that
is `success: 15` on the item whose `id` is the asked id (`unknown`), the `success: 1` item with
`visible: false` (`invisible`), or no, a null or an empty `assets.community_icon` (`no_icon`). Everything else
is `failed` and retried with back-off, each cause with its own reason for the logs: `redirect` (3xx), `status`
(any other non-200, 4xx included), `too_large`, `content_type` (anything but `application/json`, with or
without parameters), `not_json`, `shape` (no item, `visible` or `assets` of the wrong type, …), `app_mismatch`
(no item for the asked `id`, or a `success: 1` item whose `appid` is another), `success_code` (any `success`
but 1 and 15) and `bad_icon` (a `community_icon` that is not 40 lowercase hex).
