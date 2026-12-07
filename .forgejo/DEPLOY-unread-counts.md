# Deploying unread counts (server half)

For Charles to run himself. Nothing here has been run by an agent: no branch pushed, no pull
request opened, no image built or pushed, no manifest changed in `~/projects/fluxer`, no `kubectl`
command run, and no request sent to `fluxer.forked.io`.

What ships: the server half of "Unread counts in the community rail" (charles/fluxer-native, plan
`docs/superpowers/plans/2026-12-07-flaxative-unread-counts.md`), branch `feat-unread-counts` of
`charles/fluxer`, cut from `main` at `92fbde20e` (the plan named `7cc3023b6`; `main` had moved).
A community icon in Flaxative shows how many messages are unread there; the server counts them.

- **API:** `POST /read-states/unread-counts` (up to 100 channel ids; answers, per viewable community
  channel, the messages newer than the user's read marker, capped at 100; writes nothing; 10 requests
  per 10 s per user); `unread_count` and `unread_through` on READY's read states, only for a session
  that identified with bit 30 and is not a bot, at most 100 channels, within a 1.5 s budget;
  `features.unread_counts: true` in `/.well-known/fluxer`; `unread_counts` in the session data's
  `enabled_gateway_features`.
- **Gateway:** identify flag bit 30 (`1 << 30`, `UNREAD_COUNTS`) forwarded to the session RPC as
  `unread_counts_capable: true`; `unread_counts` in READY's `gateway_features` when the API opts in.
- **Worker:** nothing new (it runs the api image, so it rolls with it).

Docs: `fluxer_docs` pages "Read states" (the two keys, "Unread counts", "Get unread counts"),
"Client commands" (session flag `UNREAD_COUNTS`), "Events" (READY's `unread_counts`) and "Instance"
(`features.unread_counts`). Upstream-sync checklist: the "unread counts" section of
`.forgejo/SYNC-NOTES.md`.

**Smaller than member cosmetics:** no database change, no new table or column, no new image, no
manifest patch, no environment variable, no secret, no new outbound host, no worker job, no limit
key. Nothing is written by the new code, so a rollback has nothing to undo.

**Who pays:** only sessions that set bit 30, i.e. Flaxative builds with the client half. The web
app, the desktop app, today's Flaxative and bots set no such bit and run no count. Per READY with
the bit: one batched `channel_state` read, one "viewable channels" call to the gateway per
community with an unread channel, and per unread channel (at most 100) one bucket-list read and
usually one range read of at most 100 message ids. READY waits for counts at most 1.5 s, and only
when counting is slower than the rest of READY; whatever is not counted by then is left out.

## What changes, per image

| Image | Changes | Needed? |
| --- | --- | --- |
| api (also runs the worker) | the route, the READY counts, discovery, the opt-in | yes |
| gateway | bit 30 forwarded to the session RPC; `unread_counts` in READY when the API opts in | yes |
| media-proxy, app-proxy-self-hosted, admin | nothing | no, but see step 0 |

## 0. Images

`scripts/pin-images.sh` pins every image in its `FORK_IMAGES` list (api, gateway, media-proxy,
app-proxy-self-hosted, admin) to the one tag it is given (as `DEPLOY-guild-tags.md` notes), so
**all five images must exist under that tag**, even though only api and gateway change. The plan's
`images` = `api,gateway` is therefore not enough for `pin-images.sh "$TAG"`; build all five (empty
`images`). The three unchanged images rebuild from the same code.

Either:

- **Merge first** (simplest): push the branch, open and merge the PR (step 1). The push to `main`
  builds all five and moves `:soundboard`; `TAG` is then `2026.1120.185209-sb.<sha9 of main's head>`.
- **Or build the branch:** push `feat-unread-counts` to `charles/fluxer` and dispatch the image build
  on it, from inside `~/src/fluxer-native`:

  ```sh
  tools/fj.sh POST /repos/charles/fluxer/actions/workflows/build-images.yaml/dispatches \
    '{"ref":"feat-unread-counts","inputs":{"images":""}}'
  ```

  Empty `images` builds all five, pushed as
  `registry.forked.io/charles/fluxer-<image>:2026.1120.185209-sb.<sha9>`, `<sha9>` being the first
  nine characters of the branch head the run checks out (`2026.1120.185209` is
  `.forgejo/upstream-version`). The moving `:soundboard` tag is pushed only from `refs/heads/main`,
  so a branch build leaves it alone. If the run dies at bootstrap with an empty log (a known quirk of
  this runner), dispatch it once more.

Record the tag and the digests here once built (`docker login registry.forked.io` first; the images
are private):

```sh
for i in api gateway media-proxy app-proxy-self-hosted admin; do
  docker buildx imagetools inspect registry.forked.io/charles/fluxer-$i:$TAG | grep -m1 Digest
done
```

| Image | Tag | Digest |
| --- | --- | --- |
| api | | |
| gateway | | |
| media-proxy | | |
| app-proxy-self-hosted | | |
| admin | | |

Below, `TAG` is that tag: `TAG=2026.1120.185209-sb.<sha9>`.

## 1. Merge (or deploy the branch tag)

The branch exists only in the local checkout (`~/src/fluxer-activities`, branch
`feat-unread-counts`); no agent pushed it or opened a PR. Push it to `charles/fluxer`, open the PR
`feat-unread-counts` → `main` ("Unread counts (server half)") and merge it, or deploy the branch tag
from step 0 as it is. The images are the same code either way.

- Check: the PR shows merged, or you have the tag from the table above.
- Clients: nothing changes yet.

## 2. Back up

```sh
cd ~/projects/fluxer
grep -m1 -o 'fluxer-api:[^"@ ]*' k8s/50-core.yaml   # the tag running now: the rollback target
STAMP=$(date +%Y%m%d-%H%M)
cp -a k8s k8s.bak-$STAMP-pre-unread-counts
umask 077   # the dump holds every account: readable by you only
kubectl -n fluxer exec deploy/postgres -- pg_dump -U fluxer -Fc fluxer \
  > backups/fluxer-pg-$STAMP-pre-unread-counts.dump
```

The routine dump only: no database change is made and the new code writes nothing. Nothing is
written to the media bucket.

- Check: `ls -la backups/ | tail -2` shows a dump close in size to the last one, mode `-rw-------`.
- Clients: nothing changes.

## 3. Pin

```sh
cd ~/projects/fluxer
scripts/pin-images.sh "$TAG"
diff -ru k8s.bak-$STAMP-pre-unread-counts k8s   # only the fork image lines should change
```

**No manifest patch**: no new image, no new environment variable, no secret, no config change.

- Check: `pin-images.sh` prints `<image>  fork  $TAG` for api, gateway, media-proxy,
  app-proxy-self-hosted and admin.
- Check: in the `diff`, the upstream `image:` lines (snowflakes, users, gifs, messages, unfurl, push,
  static) are unchanged. If one moved, upstream's `v1` moved since the last sync: keep the old line
  (copy it back from `k8s.bak-…-pre-unread-counts/`) unless you mean to take it.
- Clients: nothing changes (files only).

## 4. Apply

Do **not** use `scripts/apply.sh`: it runs `scripts/gen-secrets.sh`, which regenerates secrets.

```sh
cd ~/projects/fluxer
kubectl apply -f k8s/50-core.yaml
for d in api worker gateway media-proxy app-proxy admin; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

The change is in `api`, `worker` (same image) and `gateway`; media-proxy, app-proxy and admin roll
too because their tag changed, with the same code. `scripts/upgrade.sh` is not needed (it would
restart the gateway a second time).

- Check: every `rollout status` ends with `successfully rolled out`, and `kubectl -n fluxer get pods`
  shows no `CrashLoopBackOff` or `ImagePullBackOff`.
- Check: `kubectl -n fluxer logs deploy/api --since=10m | grep -ciE 'error|fatal'` is no higher than
  usual.
- Clients, while it rolls (a minute or two):
  - **The gateway restart closes every websocket once.** Flaxative, the web app and the desktop app
    reconnect and resume or re-identify by themselves; voice calls in progress drop and must be
    rejoined.
  - Nothing else is visible: no released client sets bit 30.

### Order, and every mixed-version pair

`kubectl apply` rolls every deployment at once, and every pair below is tolerated. If you roll by
hand: **api and worker first, then gateway**, so that no READY lists `unread_counts` while an old
API pod can still answer the route.

| While these run together | What happens |
| --- | --- |
| new API, old gateway | the old gateway forwards no bit 30 and its READY lists no `unread_counts` (its opt-in list is fixed): no counts, no route calls |
| old API, new gateway | the gateway sends `unread_counts_capable`; the old API's session request schema drops keys it does not know, and its session data does not opt in, so READY lists no `unread_counts` |
| old and new API pods | a session answered by a new pod gets counts and READY lists `unread_counts` (with a new gateway); its client may then call the route on an old pod and get 404, which the client treats as a failed request (it retries a bounded number of times, then keeps the plain pill for those channels until its next READY) |

## 5. Database

**Nothing.** Production runs the Postgres key-value backend: no table, no column, no DDL, no
migration, on Postgres KV or Cassandra. The count reads `channel_state`,
`channel_message_buckets` and `messages` (message ids only) with statements the KV planner plans
without a scan (`UnreadCountPostgresKvPlan.test.ts`), and writes nothing. Valkey: one new rate-limit
bucket, `read_state:unread_counts`.

## 6. Check the feature

Only once every `rollout status` in step 4 has reported `successfully rolled out`.

1. **Discovery:**

   ```sh
   curl -s https://fluxer.forked.io/.well-known/fluxer | python3 -c 'import json,sys;print(json.load(sys.stdin)["features"].get("unread_counts"))'
   ```

   prints `True`.
2. **Flaxative** (a build with the client half): READY lists `unread_counts` in `gateway_features`,
   and the community icons show numbers where they showed the white pill. Go through the items of
   `docs/acceptance/unread-counts.md` in `charles/fluxer-native` (written by the client half's last
   task). Today's Flaxative builds keep showing the plain pill.
3. **The `count_unread` timing.** READY carries the API's timings as `_timings` for staff accounts
   only (the gateway strips it for others). For a session that set bit 30, its steps include
   `count_unread`:

   ```text
   READY.d._timings.steps.count_unread.duration_us
   ```

   in microseconds. It is measured from the start of counting (beside the rest of READY) to the
   moment READY stops waiting for it, so when counting finishes before the rest of READY, it shows
   the time to that point (an upper bound). A value near `1500000` means the 1.5 s budget cut
   counting short and some rows went out without a count. Read it from a client that shows or logs
   the raw READY of a staff account identifying with bit 30 (no released client prints it; how
   Flaxative exposes it was not checked).
4. **Logs:** nothing names a channel's content, author or name. Lines to look for when counts seem
   missing (ids only):

   ```sh
   kubectl -n fluxer logs deploy/api --since=30m | grep -E 'Unread count'
   ```

   `Unread count: viewable channels timed out` (a community's gateway call took over 1 s: that
   community gets no counts), `Unread count failed; channel left out`, `Unread count for READY
   failed; READY goes without counts`. None of them fails a session start.

- Clients: unchanged from step 4.

## 7. Rollback

Back to the tag recorded in step 2:

```sh
cd ~/projects/fluxer
scripts/pin-images.sh <previous tag>        # or: cp -a k8s.bak-<stamp>-pre-unread-counts/*.yaml k8s/
kubectl apply -f k8s/50-core.yaml
for d in api worker gateway media-proxy app-proxy admin; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

- Check: `/.well-known/fluxer` no longer has `features.unread_counts`.
- Data: nothing to undo; the new code wrote nothing. Restoring the dump is never needed for this
  release.
- Clients: another gateway reconnect. The old gateway ignores bit 30 (undefined bits are ignored)
  and its READY no longer lists `unread_counts`, so Flaxative shows plain pills again at its next
  READY and sends no count request.

## 8. Afterwards: the GitHub copy

Bring the GitHub copy `chdao/fluxer` up to date by the usual history rewrite (noreply addresses), as
its own step, once the branch is merged into the fork's `main`. **Never push the Forgejo branch there
as it is**: its commits carry real e-mail addresses.

## Checks run on the branch (by the agent, before this note)

On `feat-unread-counts` with this note's commit (no services; in-memory harness):

- `fluxer_api` full vitest suite: 704 of 707 files pass; the 3 failing files
  (`stripe/tests/StripeUtils.test.ts`, `worker/tasks/HarvestUserData.test.ts`,
  `worker/tests/ThreadMaintenanceSweeps.test.ts`, 25 tests) fail identically on the base
  `92fbde20e` on the same machine (Node 22 lacks `fs.promises.mkdtempDisposable`; date-dependent
  Stripe helpers) and touch nothing of this branch.
- `@fluxer/constants` and `@fluxer/schema` tests; `tsc --noEmit` in `fluxer_api`,
  `packages/constants`, `packages/schema`; `astro check` in `fluxer_docs`; biome on every touched
  TypeScript file; `pnpm openapi:generate` (no drift) and `pnpm openapi:validate`.
- Gateway (`erlang:28.5.0.8-slim`): `rebar3 compile`; `rebar3 eunit` on every test module that does
  not need the member-list NIF (which needs the Rust NIF build, not available there), including
  `unread_counts_features_tests` and the other `*_features_tests`. The only failures,
  `push_spoiler_preview_tests` (2), fail identically on the base.
- Not run here: the repository-wide `pnpm typecheck` (stops at `fluxer_app`'s wasm build: no wasm32
  target on this machine) and `pnpm lint` (already fails on the base in two files this branch does
  not touch). The CI image build is the first full typecheck of the web app on this branch; the
  branch changes no `fluxer_app` file.
