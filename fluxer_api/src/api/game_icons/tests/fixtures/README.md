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
