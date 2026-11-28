# Steam GetItems fixtures

Hand-written from the game icons design, spec §3.3 (the 2026-11-27 probe). **Nothing here was
requested from Steam**, and no test or script may request it: tests answer from these files.

- `steam_getitems_1145360.json`: the trimmed shape of `IStoreBrowseService/GetItems/v1` for Hades
  (1145360) with `data_request.include_assets`: `store_items[0]` with `appid`, `success: 1`,
  `visible`, `name`, the hash-free asset file names and `assets.community_icon`. The spec records
  that hash only as `8a3fca36…9abc`; the middle 28 hex characters here are made up.
- `steam_getitems_unknown_1.json`: the answer for an unknown id (probe, id 1): `success: 15` and no
  assets.

Other answers (invisible, hostile, oversize, …) are mutations of these made in the tests.

What the fetcher makes of an answer (spec §6.2, amended 2026-11-28): `none` only for a well-formed
answer, that is `success: 15` for the asked id (`unknown`), the item with `visible: false`
(`invisible`), or no, a null or an empty `assets.community_icon` (`no_icon`). Everything else is
`failed` and retried with back-off, each cause with its own reason for the logs: `redirect` (3xx),
`status` (any other non-200, 4xx included), `too_large`, `content_type`, `not_json`, `shape` (no
item, `visible` or `assets` of the wrong type, …), `app_mismatch`, `success_code` (any `success`
but 1 and 15) and `bad_icon` (a `community_icon` that is not 40 lowercase hex).
