# Deploying unread counts (server half)

For Charles to run himself. Nothing here has been run by an agent: no branch pushed, no pull
request opened, no image built or pushed, no manifest changed in `~/projects/fluxer`, no `kubectl`
command run, and no request sent to `fluxer.forked.io`.

What ships: the server half of "Unread counts in the community rail" (charles/fluxer-native, plan
`docs/superpowers/plans/2026-12-07-flaxative-unread-counts.md`), branch `feat-unread-counts` of
`charles/fluxer` with the review fixes (local branch `uc-fix`, cut from it), cut from `main` at
`92fbde20e` (the plan named `7cc3023b6`; `main` had moved). A community icon in Flaxative shows how
many messages are unread there; the server counts them.

- **API:** `POST /read-states/unread-counts` (up to 100 channel ids; answers, per community channel
  whose messages the user could read, the messages newer than the user's read marker, capped at 100;
  writes nothing; 10 requests per 10 s per user; answers within 2 s, leaving out the channels not
  counted by then); `unread_count` and `unread_through` on READY's read
  states, only for a session that identified with bit 30 and is not a bot, at most 100 channels,
  within a 1.5 s budget; `features.unread_counts` in `/.well-known/fluxer`; `unread_counts` in the
  session data's `enabled_gateway_features`; the limit key `feature_unread_counts` (default 1), the
  off switch (section 7).
- **Gateway:** identify flag bit 30 (`1 << 30`, `UNREAD_COUNTS`) forwarded to the session RPC as
  `unread_counts_capable: true`; `unread_counts` in READY's `gateway_features` when the API opts in
  (and does not list it in `disabled_gateway_features`).
- **Worker:** nothing new (it runs the api image, so it rolls with it).

Who may get a count: the same rule as reading the channel's messages (`GET /channels/{id}/messages`):
a community channel (not a DM, group DM, thread or category) of a community the user is in, that the
user can view, with Read Message History (without it, the community's message history cutoff, and
then only the messages from the cutoff on are counted), and not age-restricted unless the user may
open age-restricted channels.

Docs: `fluxer_docs` pages "Read states" (the two keys, "Unread counts", "Get unread counts"),
"Client commands" (session flag `UNREAD_COUNTS`), "Events" (READY's `unread_counts`) and "Instance"
(`features.unread_counts`, `feature_unread_counts`). Upstream-sync checklist: the "unread counts"
section of `.forgejo/SYNC-NOTES.md`.

**Smaller than member cosmetics:** no database change, no new table or column, no new image, no
manifest patch, no environment variable, no secret, no new outbound host, no worker job. One limit
key, `feature_unread_counts`, on by default: nothing to set to turn the feature on. Nothing is
written by the new code, so a rollback has nothing to undo.

**Who pays:** only sessions that set bit 30, i.e. Flaxative builds with the client half. The web
app, the desktop app, today's Flaxative and bots set no such bit and run no count. Per READY with
the bit: one batched `channel_state` read; the channel meta of unread rows not stamped with their
community (an in-process cache); one "viewable channels" call to the gateway per community with an
unread channel; one permissions call to the gateway per viewable unread channel (at most 100,
answered from the gateway's memory); one community read from the gateway per community where a
channel lacks Read Message History or the user may not open age-restricted channels; for such a
user, one or two multi-key reads of channel rows; and per unread channel (at most 100) one
bucket-list read and usually one range read of at most 100 message keys (`row_key` only on the
Postgres key-value backend: no message body is read). READY waits for counts at most 1.5 s, and only
when counting is slower than the rest of READY; whatever is not counted by then is left out, and no
further gateway call or count starts. The route has one overall deadline of 2 s
(`UNREAD_COUNT_REQUEST_BUDGET_MS`), with the same rule.

## What changes, per image

| Image | Changes | Pinned by this deploy? |
| --- | --- | --- |
| api (also runs the worker) | the route, the READY counts, discovery, the opt-in, the limit key | yes |
| gateway | bit 30 forwarded to the session RPC; `unread_counts` in READY when the API opts in | yes |
| media-proxy, admin | nothing of this feature | no: they stay on their current tags |
| app-proxy-self-hosted | serves the web app bundle, which this branch would really rebuild: the shared packages `@fluxer/constants`, `@fluxer/schema` and `@fluxer/limits` changed | no: it stays on its current tag |

The admin panel needs no new image: its Limits page lists the keys the API reports, so the running
admin shows "Unread Counts" (category Features) once the new API runs.

## 0. Images

Only **api** and **gateway** are built and pinned. Production pins four different fork tags today
(api/worker, gateway, media-proxy and app-proxy-self-hosted, admin; step 2 records them), and this
deploy moves only the api, worker and gateway lines.

Either:

- **Merge first:** push the branch, open and merge the PR (step 1). The push to `main` builds all
  five images and moves `:soundboard`; `TAG` is then `2026.1120.185209-sb.<sha9 of main's head>`.
  Only api and gateway are pinned below; the other three images of that tag stay unused.
- **Or build the branch:** push `feat-unread-counts` to `charles/fluxer` and dispatch the image build
  on it for the two images, from inside `~/src/fluxer-native`:

  ```sh
  tools/fj.sh POST /repos/charles/fluxer/actions/workflows/build-images.yaml/dispatches \
    '{"ref":"feat-unread-counts","inputs":{"images":"api gateway"}}'
  ```

  The two images are pushed as `registry.forked.io/charles/fluxer-<image>:2026.1120.185209-sb.<sha9>`,
  `<sha9>` being the first nine characters of the branch head the run checks out
  (`2026.1120.185209` is `.forgejo/upstream-version`). The moving `:soundboard` tag is pushed only
  from `refs/heads/main`, so a branch build leaves it alone. If the run dies at bootstrap with an
  empty log (a known quirk of this runner), dispatch it once more.

**Do not use `scripts/pin-images.sh "$TAG"` for this deploy.** It sets all five fork images
(api, gateway, media-proxy, app-proxy-self-hosted, admin) to the one tag, so media-proxy, admin and
app-proxy-self-hosted would move forward too (app-proxy-self-hosted with a really rebuilt web app
bundle, since shared packages changed), and it re-pins every upstream image to the current `v1`
digest. Step 3 pins the two images by hand instead.

Record the tag and the digests once built (`docker login registry.forked.io` first; the images are
private):

```sh
for i in api gateway; do
  docker buildx imagetools inspect registry.forked.io/charles/fluxer-$i:$TAG | grep -m1 Digest
done
```

| Image | Tag | Digest |
| --- | --- | --- |
| api | | |
| gateway | | |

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
STAMP=$(date +%Y%m%d-%H%M)
cp -a k8s k8s.bak-$STAMP-pre-unread-counts
# Every image tag running now (four different fork tags today, plus the upstream ones): the rollback target.
grep -o 'fluxer-[a-z-]*:[^"@ ]*' k8s/50-core.yaml | sort -u | tee k8s.bak-$STAMP-pre-unread-counts/PINNED-TAGS.txt
umask 077   # the dump holds every account: readable by you only
kubectl -n fluxer exec deploy/postgres -- pg_dump -U fluxer -Fc fluxer \
  > backups/fluxer-pg-$STAMP-pre-unread-counts.dump
```

The routine dump only: no database change is made and the new code writes nothing. Nothing is
written to the media bucket.

- Check: `PINNED-TAGS.txt` lists one line per image, today `fluxer-api:…-sb.92fbde20e`,
  `fluxer-gateway:…-sb.12cb6bc22`, `fluxer-media-proxy:…-sb.27016e2bf`,
  `fluxer-app-proxy-self-hosted:…-sb.27016e2bf`, `fluxer-admin:…-sb.76f585427`, `fluxer-push:v1`,
  `fluxer-static:v1`.
- Check: `ls -la backups/ | tail -2` shows a dump close in size to the last one, mode `-rw-------`.
- Clients: nothing changes.

## 3. Pin api, worker and gateway

```sh
cd ~/projects/fluxer
sed -i -E "s#(image: registry\.forked\.io/charles/fluxer-(api|gateway)):[^@\" ]+\$#\1:$TAG#" k8s/50-core.yaml
diff -ru k8s.bak-$STAMP-pre-unread-counts k8s
```

The api image line appears twice (the `api` and `worker` deployments); the gateway line once.

**No manifest patch**: no new image, no new environment variable, no secret, no config change.

- Check: the `diff` shows exactly three changed `image:` lines, two `fluxer-api` and one
  `fluxer-gateway`, all ending in `:$TAG`; the media-proxy, app-proxy-self-hosted and admin lines and
  every upstream (`ghcr.io`) line are unchanged. (`PINNED-TAGS.txt` appears as a file only in the
  backup copy.)
- Clients: nothing changes (files only).

## 4. Apply

Do **not** use `scripts/apply.sh`: it runs `scripts/gen-secrets.sh`, which regenerates secrets.

```sh
cd ~/projects/fluxer
kubectl apply -f k8s/50-core.yaml
for d in api worker gateway; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

Only `api`, `worker` (same image) and `gateway` roll; the other deployments are unchanged and
`kubectl apply` leaves them running. `scripts/upgrade.sh` is not needed (it would restart the gateway
a second time).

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

`kubectl apply` rolls the three deployments at once, and every pair below is tolerated. If you roll
by hand: **api and worker first, then gateway**, so that no READY lists `unread_counts` while an old
API pod can still answer the route.

| While these run together | What happens |
| --- | --- |
| new API, old gateway | the old gateway forwards no bit 30 and its READY lists no `unread_counts` (its opt-in list is fixed): no counts, no route calls |
| old API, new gateway | the gateway sends `unread_counts_capable`; the old API's session request schema drops keys it does not know, and its session data does not opt in, so READY lists no `unread_counts` |
| old and new API pods | a session answered by a new pod gets counts and READY lists `unread_counts` (with a new gateway); its client may then call the route on an old pod and get 404, which the client treats as a failed request (it retries a bounded number of times, then keeps the plain pill for those channels until its next READY) |

## 5. Database

**Nothing.** Production runs the Postgres key-value backend: no table, no column, no DDL, no
migration, on Postgres KV or Cassandra. The count reads `channel_state`,
`channel_message_buckets` and `messages` with statements the KV planner plans without a scan; the
count's two `messages` reads select `row_key` only, never `row_data`. That key-only path of the
executor is **opt-in**: only a select built with `keyOnly: true` takes it, and only the unread
count's two message-id reads (`fetchMessageIdsLatestDescQuery`, `fetchMessageIdsAfterDescQuery`) set
it. Every other select, including the existing key-column reads (the bucket index on every message
history fetch, the message deletion reads) and reads of tables whose columns are all key columns,
sends exactly the SQL and statement name it sends on `origin/main`
(`PostgresKvKeyOnlyOptIn.test.ts` compares them; `UnreadCountPostgresKvPlan.test.ts` checks the
count's SQL). It writes nothing. Valkey: one new rate-limit bucket, `read_state:unread_counts`. The limit key is
stored in the instance's limit configuration only if you change it (section 7).

## 6. Check the feature

Only once every `rollout status` in step 4 has reported `successfully rolled out`.

1. **Discovery:**

   ```sh
   curl -s https://fluxer.forked.io/.well-known/fluxer | python3 -c 'import json,sys;print(json.load(sys.stdin)["features"].get("unread_counts"))'
   ```

   prints `True`.
2. **Limits page** (admin panel): "Unread Counts" (`feature_unread_counts`, category Features) is
   listed, on.
3. **Flaxative** (a build with the client half): READY lists `unread_counts` in `gateway_features`,
   and the community icons show numbers where they showed the white pill. Go through the items of
   `docs/acceptance/unread-counts.md` in `charles/fluxer-native` (written by the client half's last
   task). Today's Flaxative builds keep showing the plain pill.
4. **Logs:** nothing names a channel's content, author or name. Lines to look for when counts seem
   missing or slow (ids only):

   ```sh
   kubectl -n fluxer logs deploy/api --since=30m | grep -E 'Unread count'
   ```

   `Unread count: viewable channels timed out`, `Unread count: permissions timed out` or
   `Unread count: guild timed out` (a gateway call took over 1 s: that community or channel gets no
   count), `Unread count: channel rows failed; age-gated channels left out`, `Unread count failed;
   channel left out`, `Unread count for READY failed; READY goes without counts`. None of them fails a
   session start. No log line carries the `count_unread` timing; READY's `_timings` (staff accounts
   only) does, but no client shows it, so do not rely on it.

- Clients: unchanged from step 4.

## 7. Turning it off (no image change)

The first thing to reach for if counts misbehave or load the database: no rollout, no gateway
restart.

- **For everyone:** in the admin panel's Limits page, set "Unread Counts" (`feature_unread_counts`)
  to **0 in every limit rule that mentions it**, including the stock `premium` rule if your instance
  has one, and in one rule that matches everyone (a rule that leaves it unset keeps the default, 1).
  Then discovery says `features.unread_counts: false`, the session data lists `unread_counts` in
  `disabled_gateway_features` so READY no longer lists it, READY carries no counts and runs no count
  at all, and `POST /read-states/unread-counts` answers 404 as an unknown route does.
- **For some users:** a rule (with a trait filter) setting it to 0 turns it off for those users only:
  their READY, their route; discovery stays `true` while someone may still use it.
- Sessions already connected keep the `gateway_features` of their READY until they reconnect: their
  client may still call the route and gets 404, which it treats as a failed request (bounded
  retries, then the plain pill). New READYs take the change at once.
- Turning it back on (1, or remove the 0s) restores everything: nothing was stored.
- Check: the discovery `curl` of step 6 prints `False`.

## 8. Rollback

Prefer section 7: it switches the feature off with no restart. To remove the code, restore the
backup copy of step 2:

```sh
cd ~/projects/fluxer
cp -a k8s.bak-<stamp>-pre-unread-counts/*.yaml k8s/
kubectl apply -f k8s/50-core.yaml
for d in api worker gateway; do
  kubectl -n fluxer rollout status deployment "$d" --timeout=10m
done
```

- Check: `grep -o 'fluxer-[a-z-]*:[^"@ ]*' k8s/50-core.yaml | sort -u | diff - k8s.bak-<stamp>-pre-unread-counts/PINNED-TAGS.txt`
  prints nothing, and `/.well-known/fluxer` no longer has `features.unread_counts`.
- **Rolling back api and worker alone is enough to switch the feature off**, and avoids a second
  gateway restart: old API with the new gateway is a tolerated pair (step 4's table: the old API
  does not opt in, so READY lists no `unread_counts`). To do that, restore the backup copy as above
  but, before `kubectl apply`, set the gateway line back to the new tag
  (`sed -i -E "s#(image: registry\.forked\.io/charles/fluxer-gateway):[^@\" ]+\$#\1:$TAG#" k8s/50-core.yaml`),
  and wait for `api` and `worker` only.
- Data: nothing to undo; the new code wrote nothing. Restoring the dump is never needed for this
  release. An old API ignores a stored `feature_unread_counts` (it reads only the keys it knows).
- Clients: with the gateway rolled back too, another reconnect. The old gateway ignores bit 30
  (undefined bits are ignored) and its READY no longer lists `unread_counts`, so Flaxative shows plain
  pills again at its next READY and sends no count request.

## 9. Afterwards: the GitHub copy

Bring the GitHub copy `chdao/fluxer` up to date by the usual history rewrite (noreply addresses), as
its own step, once the branch is merged into the fork's `main`. **Never push the Forgejo branch there
as it is**: its commits carry real e-mail addresses.

## Checks run on the branch (by the agent, before this note)

On `feat-unread-counts` with this note's first commit (no services; in-memory harness):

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

With the review fixes (`uc-fix`): `tsc --noEmit` in `fluxer_api`, `packages/constants` and
`packages/limits`; biome on the touched files; `pnpm openapi:generate` and `openapi:validate`; the
`read_state`, `rpc`, `instance`, `database` and `channel/repositories/message` vitest suites. The
gateway is unchanged by the fixes.

With the second review fixes (`uc-fix2`: the key-only read made opt-in, the abort signal threaded into
authorisation, the route's 2 s deadline): `tsc --noEmit` in `fluxer_api` and `packages/constants`;
biome on the touched files; the `database`, `read_state`, `instance`, `rpc` and
`channel/repositories/message` vitest suites (45 files, 351 tests). `PostgresKvKeyOnlyOptIn.test.ts`
compares the SQL and statement names of representative existing selects with those recorded on
`origin/main` `92fbde20e`; on the previous head `8fc1972d4` six of them differed (`_keys`).
