# Message retention (charles/fluxer-native#1589)

Branch `feat-message-retention` of `charles/fluxer`, cut from `origin/main` at `d44075ebb` (what production
runs). Nothing here has been pushed or deployed by an agent.

## Findings first: where messages live and how they are deleted (production topology)

- **Storage.** Messages are rows of the logical tables `messages`, `channel_message_buckets`,
  `channel_empty_buckets`, `channel_state`, `messages_by_author_id_v2`, `channel_pins`, `attachment_lookup`,
  `message_reactions` (+ the reaction count tables). Production runs the Postgres key-value backend
  (`FLUXER_DATABASE_BACKEND=postgres`): the same logical tables, no DDL. The API reads and writes them itself
  through `@app/api/database/CassandraQueryExecution` (the executor picks Cassandra or Postgres KV).
- **The upstream `messages` service** (`fluxer_messages`, Rust, pinned by digest, not built by the fork) is a
  **read/response builder** over NATS: its only operations are `GetResponseById`, `BuildResponse`,
  `BuildResponses`, `ListResponses` and `ExtractMentions` (`fluxer_messages/src/types.rs`). It reads the same
  tables, has no cache of message rows, and the only rows it deletes are orphans it trips over while reading
  (`cleanup_orphaned_messages`). **It has no delete operation and is not on any delete path.** So nothing the
  fork adds to the API has to go through it, and the fields it drops (it builds message objects only) do not
  matter here: retention adds fields to guilds and channels, which the API maps itself.
- **Every delete path is in the API process** (and the worker, which is the same image): single delete
  (`MessageDeleteService.finishDelete`), bulk delete (`MessageDeleteService.bulkDeleteMessages`), the ban
  "delete messages" window (`deleteUserMessagesInGuild`), self-deletion and user purges
  (`UserMessageDeletionService.deleteMessageBatches`). They all do the same steps, which retention copies in
  the same order:
  1. `purgeMessageAttachments(message, storageService, purgeQueue)` per message: deletes each attachment
     object from the bucket (S3 or filesystem) and queues its CDN URL for a purge;
  2. `channelRepository.messages.bulkDeleteMessages(channelId, ids)` (100 per call; the rows of every table
     above, reaction counters, empty-bucket bookkeeping and `channel_state` repair);
  3. `decrementThreadMessageCount` (threads only);
  4. `MESSAGE_DELETE_BULK` to the channel through the gateway (`dispatchMessageDeleteBulk`), so open clients
     drop them;
  5. `enqueueCrosspostSourceRemoval` (crossposted copies in following channels), and
  6. the search index deletion (`queueMessageSearchDocumentDeletion`).
- **Whole threads** are removed by `ThreadDeletionService.deleteThread` (what the admin thread delete uses):
  attachments, every message row, members, indexes, the auto-archive queue entry, `THREAD_DELETE` to the
  community and the `HAS_THREAD` flag cleared on the parent's source message (`MESSAGE_UPDATE`). Retention
  calls it with `recordGuildAudit: false` and counts the thread in its own summary entry.
- **Gateway.** The Gleam gateway keeps guild properties and channel objects as raw JSON (`guild_copy_test`
  pins it for the fork's guild fields; channel `rich_name` already rides the same path), so the new
  `message_retention_seconds` keys reach `GUILD_CREATE`, READY, `GUILD_UPDATE` and `CHANNEL_UPDATE` with **no
  gateway change**. `MESSAGE_DELETE_BULK` and `THREAD_DELETE` are existing events.

## The setting

| Where | Field | Values | Meaning |
| --- | --- | --- | --- |
| Guild object, `PATCH /guilds/{id}` | `message_retention_seconds` | `null` or an allowed value | `null`: off |
| Channel object, `PATCH /channels/{id}` (text, announcement, voice, stage, forum, media) | `message_retention_seconds` | `null`, `0` or an allowed value | `null`: use the community's; `0`: off here even when the community has one |

Allowed non-zero values: 86400 (1 day), 604800 (1 week), 2592000 (30 days), 7776000 (90 days),
15552000 (180 days), 31536000 (365 days). Anything else is `400 INVALID_FORM_BODY` with the code
`MESSAGE_RETENTION_INVALID_DURATION` on the field. The guild field refuses `0` (off is `null` there).

- Always sent, `null` included, on the guild object and on those channel objects (as `nameplate_flags` and
  `tag`: the gateway and clients merge updates, so a key left out would keep an old value). Categories, link
  channels, DMs and threads carry no key; a PATCH on them ignores the field, as other type-specific fields are.
- **Effective value** of a channel: its own if not `null` (`0` = off), else the community's (`null` = off).
  Threads and forum posts use their **parent's** effective value. Channel creation does not take the field.
- **Permissions**: whatever already governs the PATCH: Manage Community (`MANAGE_GUILD`) for the guild,
  Manage Channels (`MANAGE_CHANNELS`) for the channel. No new permission.
- **Audit**: a change is an ordinary `GUILD_UPDATE` / `CHANNEL_UPDATE` entry with the key
  `message_retention_seconds` in its changes.
- **Capability**: `features.message_retention: true` in `/.well-known/fluxer` (discovery, where the fork
  advertises `soundboard`, `guild_tags`, ...). Not a READY `gateway_features` entry: that needs a gateway
  build, and the setting needs nothing from the gateway. Clients hide the setting unless discovery says true.

## The job: `applyMessageRetention`

A worker cron every 5 minutes (at second 50, `50 */5 * * * *`, batch lane). One run:

1. Takes a Valkey lock `message_retention:run` (10 minutes), **extends it to 10 minutes after each community**
   and releases it at the end; if the extension fails (the lock was lost) the run stops. A run also stops
   starting new work after **240 s**, well under the lock and the 5-minute interval.
2. Reads the index `message_retention_guilds` (one partition, one row per community that has set a value) and
   shuffles it, so no community starves when the run's budget runs out. The guild PATCH writes the index
   whenever it sets a non-null value; the channel PATCH whenever it sends the field and leaves the channel
   with an effective value (not only when the value changed), always after writing its row.
3. For each community: loads it and its channels. **A stored value that is not an allowed duration** (no
   PATCH accepts one, but a row could hold it) **counts as off**, with a warning log. A community with no
   effective value anywhere (and a deleted community) is dropped from the index, then read again: if a PATCH
   set a value in between, the row is written back.
4. For each channel with a value (shuffled): **cutoff = now − value**. Pages the channel oldest first
   (`listOldestBefore`: 100 per page, at most 5 pages per channel per run), **reading only through the bucket
   index between the cursor and the cutoff's bucket, at most 40 buckets (400 days) per page**. Unlike
   `listMessages` it never falls back to probing every bucket since the channel's creation and writes nothing
   (no bucket or channel-state bookkeeping, no repair; a corrupt or misplaced row is skipped). It keeps the
   messages older than the cutoff, except
   - **pinned messages** (never deleted, whatever their age);
   - **thread sources** in a text or announcement channel (messages flagged `HAS_THREAD`): they go once
     their thread is gone (see below), on a later run.
   **Right before deleting, the candidates' rows are read again** (`getMessagesFresh`, one `IN` read per
   bucket) and the rules applied again, so a message pinned or given a thread since the page was read is
   kept. (The window left is the one between that read and the delete itself, a few milliseconds.)
5. Threads and forum posts under a channel with a value: **a page per parent from a cursor** kept in Valkey
   (`message_retention:threads:<parent id>`, one day TTL, restarting when the walk ends), at most 50 threads
   per community per run, so a run never reads every thread row and every thread is reached over successive
   runs. For each:
   - its **last activity** is the later of its newest message and its **creation (`ThreadState.createdAt`)**,
     not its id: a thread started from a message has that message's id, which can be far older than the
     thread (a fresh empty thread started from an old message is kept);
   - **the whole thread is deleted** when its last activity is older than the cutoff, it holds no pinned
     message and it is not a pinned forum post. **Immediately before**, the thread row and state, its pins
     and **its actual newest message** (read from the messages at or after the cutoff, not the denormalised
     `last_message_id`) are read again; anything within the limit aborts it (the thread is pruned instead);
   - a whole-thread delete **counts the thread's `message_count` against the run's message budget**; a thread
     larger than what is left is pruned instead, so it shrinks over several runs until it fits;
   - **otherwise only its old messages go**, under the same rules, and never its starter message (the
     message whose id is the thread's id) while the thread lives.
6. Deletes in batches of 100 through the same steps as every other delete path (above), with budgets:
   **at most 1000 messages (whole threads' messages included) and 20 whole threads per run, at most 300
   messages per channel per run, at most 3000 database reads per run** (index and message pages, re-checks,
   thread pages, pins, stats), and the 240 s time budget. A large backlog (a 1-day value set on a channel
   with years of history) drains over successive runs (about 12,000 messages an hour at most), never in one
   burst. The worker logs `stoppedEarly: budget|lock` when a run ends before the end of the index.
7. **Audit: at most one entry per community per hour** (Charles, after the first deploy). Each run adds what
   it deleted in a community to that community's pending counts in Valkey
   (`message_retention:audit:<guild id>`, JSON `{window_start, count, channel_count, thread_count}`, TTL 2 h as a
   safety net) and lists the community in `message_retention:audit:pending`. The window opens with the first
   counts. **At the end of every run** (even one that stopped early on its budget) the job looks at every
   pending community, including those that deleted nothing this run and those dropped from the index, and
   writes the entry for each window that is at least an hour old: action `MESSAGE_RETENTION_DELETE` (136),
   actor the system user (id 0), no target, options `count` (messages deleted one by one), `channel_count` and
   `thread_count` (whole threads deleted), each summed over the window's runs (a channel touched in two runs
   counts twice in `channel_count`). So the last partial hour is written within about 5 minutes of the hour
   ending. Action, actor and option keys are unchanged, so clients need nothing new. A window that deleted
   nothing writes nothing.

   **Robustness: at-most-once, never double-counted.** The flush takes the counts with an atomic `GETDEL`,
   then writes the entry; if the write throws, the counts are put back (merged with anything added since, the
   earlier window start kept) and the next run retries. A crash between the `GETDEL` and the write loses that
   one entry; it is never written twice. Only the job writes these keys, and only under the run lock, so the
   read-modify-write that adds a run's counts does not race. If the job stops for over 2 hours, pending counts
   expire unwritten.

Errors in one channel or community are logged (ids and counts only) and the run moves on; the next run
tries again. No message content is logged.

### Other writers of channel rows

A whole-row channel write built from a row read earlier must pass that row as `oldData`, or it writes back
every column that changed since (a retention value set meanwhile, for one). `sanitizeTextChannelNames` and the
category permission sync now do, as `editChannel` already did (`rebaseChangedColumns`).

### Web app

Community settings → Overview and Channel settings → Overview have the dropdown. **Turning retention on, or
shortening it** (judged on the effective value: in a channel, `null` counts the community's and `0` is off)
asks first: "Messages older than X will start being deleted within a few minutes. This cannot be undone.
Pinned messages are kept." The change is saved only on confirm.

### Why this reading of the thread rule

"A thread is deleted as a whole only when its newest message is older than the limit; otherwise only
non-pinned messages older than the limit inside it are deleted". The starter message is kept while the
thread lives because a forum post without its first message reads as broken and a text thread's first
message is what its card shows; it goes with the thread when the whole thread goes. A thread holding a pin
is never deleted whole (that would delete the pin); its other old messages still go.

## Not done (follow-ups)

- Flaxative (fluxer-native) client: separate work, against the contract above.
- The admin panel shows nothing new (no admin field).
- The message pages keep no cursor across runs: a channel whose oldest 500 messages are all pinned or thread
  sources re-reads them each run and deletes nothing older (only pins and thread sources can block it; pins
  are capped). Thread sampling does keep one.
- Buckets missing from the bucket index are not read by the job (the index is kept by every write path).

## Deploy

- **Images:** api (also runs the worker) and app-proxy-self-hosted (the web app; it asks for confirmation
  before turning retention on or shortening it). No gateway change, no
  admin change needed (its regenerated `openapi-admin.json` only gains the new enum value and fields). The
  upstream messages service is untouched.
- **Database:** Postgres KV: nothing to run. New columns `guilds.message_retention_seconds` and
  `channels.message_retention_seconds` and the new logical table `message_retention_guilds` appear on first
  write; rows written before read as null (off / use the community's). Cassandra deployments: the target
  schema (`tools/dev/cassandra_target_schema.json`) has the two `int` columns and the table.
- **Config:** no new variable, secret, port or host. The cron is built in (`applyMessageRetention`,
  `50 */5 * * * *`, batch lane); the budgets are constants (`MESSAGE_RETENTION_LIMITS`).
- **Valkey:** the audit window keys `message_retention:audit:<guild id>` and `message_retention:audit:pending`
  (2 h TTL), the lock key `message_retention:run` (10 minutes TTL, extended per community) while a run is
  going, and one cursor key per thread parent with retention, `message_retention:threads:<parent id>` (1 day
  TTL).
- **Order:** roll the worker and the api together. An old worker does not know `applyMessageRetention`: a new
  api's cron is in the worker, so nothing is queued until the new worker runs. An old api pod refuses the new
  field (`INVALID_FORM_BODY`, unknown key) or ignores it: no client offers the setting before discovery says
  `features.message_retention`, which only a new api answers.
- **Rollback:** an old image ignores the columns and the index (nothing deletes); values set stay stored and
  apply again on the next roll forward. Deleted messages do not come back: take the usual `pg_dump` first if
  you want a way back.
- **Check:** set "1 day" on a test channel holding an old message (or a message older than a day): within
  5 minutes it disappears in an open client and the community's audit log shows one
  `MESSAGE_RETENTION_DELETE` entry by the system about an hour later (the hourly window); the worker logs
  `Applied message retention` with counts. Pending counts: `valkey-cli get message_retention:audit:<guild id>`.
