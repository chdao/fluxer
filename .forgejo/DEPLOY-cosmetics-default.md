# Deploying "Use in all communities" as a standing choice (and the community banner switches)

For Charles to run himself. Nothing here has been run by an agent: no image pushed to the cluster, no
manifest changed in `~/projects/fluxer`, no `kubectl` command run, and no request sent to `fluxer.forked.io`.

What ships: branch `fix-cosmetics-default` of `charles/fluxer` (charles/fluxer-native#1541). The design,
the races and the reasoning are in `DESIGN-cosmetics-default.md`; this page is the order and the rollback.

- "Use in all communities" is kept as the user's default (`user_cosmetics_defaults`) and worn in every
  community they join or create afterwards, each field checked there.
- A community banner follows only while the user is in its community; hidden while that community is
  unavailable.
- Two community switches on `nameplate_flags`: bit 1 "Show banners from other communities", bit 4 "Let
  members wear this community's banners elsewhere" (READY feature `nameplate_switches_external`).
- `hidden_count` of the everywhere answer also counts communities hiding another community's banner.
- The data harvest exports the default (`user.json` → `name_style_default`).

## What changes, per image

| Image | Changes | Needed? |
| --- | --- | --- |
| api (also runs the worker) | the default (table, join and creation hooks, the everywhere route), the display rule for other communities' banners, bits 1 and 4 with their mask (1-31), two ledger walks `external_display_changed` and `wear_elsewhere_disabled` (task `clearNameplateWearers`, ledger `personal_nameplate:jobs`), discovery `features.nameplate_switches_external`, the READY opt-in in the session data, the harvest field | yes |
| gateway | `nameplate_switches_external` added to the opt-in READY features | only for the two switches (clients hide them until it rolls) |
| media-proxy, app-proxy, admin | nothing | no |

## 1. Back up

```sh
cd ~/projects/fluxer
STAMP=$(date +%Y%m%d-%H%M)
cp -a k8s k8s.bak-$STAMP-pre-cosmetics-default
umask 077
kubectl -n fluxer exec deploy/postgres -- pg_dump -U fluxer -Fc fluxer \
  > backups/fluxer-pg-$STAMP-pre-cosmetics-default.dump
```

Nothing existing is rewritten; the new table starts empty.

## 2. Pin and apply

```sh
scripts/pin-images.sh "$TAG"
diff -ru k8s.bak-$STAMP-pre-cosmetics-default k8s   # only the fork image lines should change
kubectl apply -f k8s/50-core.yaml
for d in api worker gateway; do kubectl -n fluxer rollout status deployment "$d" --timeout=10m; done
```

No DDL on the Postgres key-value backend (`user_cosmetics_defaults` is a logical table in `fluxer_kv`), no
secret, no config variable, no manifest change. Do not use `scripts/apply.sh`.

### Order

Roll **worker and api first (all pods), then gateway**. Any order is tolerated, with one rule:

**Do not flip `nameplate_flags` bits 1 or 4 until the api/worker roll has finished.** An old worker cannot
parse the new job kinds (dead-letter), and an old cron **drops** ledger entries it cannot parse
(`external_display:<g>`, `wear_elsewhere:<g>`), so a walk queued during the roll can be lost. No released
client can flip them: clients offer the switches only once READY lists `nameplate_switches_external`, which
needs the new gateway, rolled last. Only a hand-written PATCH could.

| While these run together | What happens |
| --- | --- |
| old and new api pods | a join on an old pod wears nothing (as today); a "set everywhere" on an old pod writes no default (the job works as before); an old pod refuses masks with bits 1 or 4 (`INVALID_FORM_BODY`, nothing written) and shows foreign banners whatever bit 1 says |
| new api, old worker | the default and joins work (no new job for them); the two new walks are not run (see the rule above) |
| new api, old gateway | READY lacks `nameplate_switches_external`: clients hide the two switches; everything else works |
| old api, new gateway | no opt-in in the session data, so READY does not list it |

## 3. Check

1. Press "Use in all communities" with a banner, then join a community by invite: the row shows the banner
   at once in other members' lists (it arrives with `GUILD_MEMBER_ADD`).
2. Create a community: you wear the banner there.
3. Wear a community's banner everywhere, leave that community, join another: no banner there; re-join the
   left community and join a third: still none (pick it again to wear it).
4. Moderation → "Name banners" shows the two new switches (client branch `fix-banner-default`).
5. `kubectl -n fluxer exec deploy/valkey -- valkey-cli zrange personal_nameplate:jobs 0 -1` is empty a
   minute after a switch flip (the walk finished).

## 4. Rollback

Re-pin the previous tag and `kubectl apply -f k8s/50-core.yaml`. Then:

- The table and the stored bits stay and are ignored. A community that set bit 4 lets its banners be worn
  elsewhere again; bit 1 stops hiding. Wears of a bit-4 community's banners made while rolled back are never
  walked after re-deploying (they stay hidden display-side); turning bit 4 off and on re-runs the walk.
- **Stale defaults:** "set everywhere" and "remove everywhere" on old code do not touch the table, so after
  a re-deploy a default can name an older choice. If that matters, wipe it before re-deploying (people press
  "Use in all communities" once more; nothing else reads the table):

  ```sh
  kubectl -n fluxer exec deploy/postgres -- psql -U fluxer fluxer \
    -c "DELETE FROM fluxer_kv WHERE table_name = 'user_cosmetics_defaults';"
  ```

  (`fluxer_kv` unless `FLUXER_POSTGRES_KV_TABLE` names another table; on Cassandra
  `TRUNCATE user_cosmetics_defaults;`.)
- Queued walks of the new kinds end in the old worker's dead-letter queue, and the old cron drops their
  ledger entries: harmless, since old code ignores both bits.

## Notes

- **Users who pressed the button before this release** have no default and press it once more. A backfill is
  proposed in the design doc, not built.
- **A personal default is kept by slot**: re-uploading a picture to that slot changes what new communities
  get; deleting it means nothing is worn.
- **Unavailable source communities** (enforcement, deletion pending) hide their banners elsewhere
  display-side, with no re-send: members already held in a gateway guild process keep showing it until that
  member is updated or the guild process restarts (the same limit as community tags).
- **Account deletion** deletes the default row. **Logs** name ids only.
