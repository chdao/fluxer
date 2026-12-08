// SPDX-License-Identifier: AGPL-3.0-or-later

// The guild side of presence activities (spec §4.6, Guild side): a guild's
// presence row reads the activities off the presence's wire, so they reach
// guild PRESENCE_UPDATE, member list rows and the presences of a member
// chunk, and a change of activities alone resyncs member lists. A row turned
// back into a presence (`row.to_presence`, the member list snapshot) keeps
// them on its wire (spec §10, risk 3).

import fluxer_gateway/core/guild
import fluxer_gateway/core/id
import fluxer_gateway/core/json_tree.{type JsonTree}
import fluxer_gateway/core/member
import fluxer_gateway/core/presence.{Idle, Invisible, Offline, Online}
import fluxer_gateway/core/raw_json.{type RawJson}
import fluxer_gateway/core/session
import fluxer_gateway/core/user
import fluxer_gateway/guild/presence/row
import fluxer_gateway/member_list/item as list_item
import gleam/bit_array
import gleam/dynamic.{type Dynamic}
import gleam/erlang/process
import gleam/int
import gleam/json
import gleam/list
import gleam/option.{type Option, None, Some}
import gleam/result
import gleam/string
import support/guild_api
import support/guild_crowd
import support/guild_fixture as fixture
import support/guild_session as fake

const fork_fixtures = "test/fixtures/fork/"

const quest = "Example Quest"

const playing =
  "[{\"type\":0,\"name\":\"Example Quest\",\"started_at\":1795285800000}]"

pub fn guild_presence_update_carries_activities_test() {
  let sent = read_tree(fork_fixtures <> "presence_update_activity.json")
  let assert Ok(user_tree) = json_tree.field(sent, "user")
  let assert Ok(wire) = json_tree.remove(sent, "guild_id")
  let assert Ok(guild) = id.guild_id(1_554_245_914_976_059_392)
  let found =
    row.from_presence(
      presence_from(user_tree, Online, json_tree.to_raw(wire)),
      owner_from(user_tree, False),
    )
  assert canonical_raw(row.update_payload(found, guild)) == canonical(sent)
}

pub fn member_list_row_carries_activities_test() {
  let sync = read_tree(fork_fixtures <> "member_list_update_activities.json")
  let assert Ok([op]) =
    json_tree.field(sync, "ops") |> result.try(json_tree.items)
  let assert Ok(items) =
    json_tree.field(op, "items") |> result.try(json_tree.items)
  let members =
    list.filter_map(items, fn(item) { json_tree.field(item, "member") })
  let statuses = [Online, Idle, Offline]
  assert list.length(members) == list.length(statuses)
  list.zip(members, statuses)
  |> list.each(fn(pair) {
    let #(sent, status) = pair
    let assert Ok(user_tree) = json_tree.field(sent, "user")
    let assert Ok(presence_tree) = json_tree.field(sent, "presence")
    let assert Ok(page) = json_tree.remove(sent, "presence")
    let owner = owner_from(user_tree, False)
    let owner =
      member.new(
        user: member.user(owner),
        nick: None,
        roles: [],
        joined_at_ms: None,
        timed_out_until_ms: None,
        wire: json_tree.to_raw(page),
      )
    let found =
      row.from_presence(
        presence_from(user_tree, status, json_tree.to_raw(presence_tree)),
        owner,
      )
    // As the guild's member list lookup does: an offline row shows the
    // default presence.
    let shown = case row.is_online(found) {
      True -> Some(row.to_raw(found))
      False -> None
    }
    let #(list_bytes, _page_bytes) = list_item.encode_raw(owner, shown)
    assert canonical_bits(list_bytes)
      == canonical(json_tree.Object([#("member", sent)]))
  })
}

pub fn member_list_resyncs_on_activity_only_change_test() {
  // The rule (the Erlang fork's member_list_resyncs_on_activity_change).
  let old = row.from_presence(online(7, None), plain_owner(7, False))
  let new = row.from_presence(online(7, Some(playing)), plain_owner(7, False))
  assert row.list_relevant_change(Some(old), new)
  assert !row.list_relevant_change(Some(new), new)
  assert !row.same(old, new)
  assert row.same(new, new)
  // And a guild with a subscribed list sends the update.
  use api <- guild_api.with_api
  let found =
    fixture.new(1)
    |> fixture.with_text(10)
    |> fixture.with_member(2, [])
    |> fixture.with_member(3, [])
  let handle = fixture.started(api, found)
  let viewer = fake.start(1)
  let player = fake.start(3)
  assert fake.is_joined(fake.join(viewer, handle))
  assert fake.is_joined(fake.join(player, handle))
  subscribe_list(viewer, handle, 10)
  let assert Some(_) =
    fake.await_event(viewer, "GUILD_MEMBER_LIST_UPDATE", 1000)
  let _ = fake.drain(viewer, 300)
  guild.send(handle.ref, guild.MemberPresence(online(3, Some(playing))))
  let assert Some(update) = await_raw(viewer, "GUILD_MEMBER_LIST_UPDATE", 1000)
  assert string.contains(update, quest)
  // The same presence again changes nothing.
  guild.send(handle.ref, guild.MemberPresence(online(3, Some(playing))))
  assert await_raw(viewer, "GUILD_MEMBER_LIST_UPDATE", 400) == None
  // Stopping the game resyncs too.
  guild.send(handle.ref, guild.MemberPresence(online(3, Some("[]"))))
  let assert Some(stopped) = await_raw(viewer, "GUILD_MEMBER_LIST_UPDATE", 1000)
  assert !string.contains(stopped, quest)
  fake.stop(viewer)
  fake.stop(player)
  fixture.stop(found)
}

pub fn offline_or_restricted_rows_have_none_test() {
  let shown = fn(status, restricted) {
    row.from_presence(
      presence.new(
        user: user_id(7),
        status:,
        mobile: False,
        afk: False,
        custom_status: None,
        wire: presence_wire(7, Some(playing)),
      ),
      plain_owner(7, restricted),
    )
    |> row.to_raw
    |> raw_json.field("activities")
    |> result.map(canonical_raw)
  }
  assert shown(Online, False) == Ok(bytes(playing))
  assert shown(Idle, False) == Ok(bytes(playing))
  assert shown(Online, True) == Ok(<<"[]">>)
  assert shown(Invisible, False) == Ok(<<"[]">>)
  assert shown(Offline, False) == Ok(<<"[]">>)
  // A presence without the key (an upstream server) shows none.
  assert row.from_presence(online(7, None), plain_owner(7, False))
    |> row.to_raw
    |> raw_json.field("activities")
    |> result.map(canonical_raw)
    == Ok(<<"[]">>)
}

pub fn presence_update_bulk_carries_activities_test() {
  // Upstream's Gleam gateway has no PRESENCE_UPDATE_BULK: the guild's bulk
  // presences are those of a member chunk, read from the rows in a large
  // guild.
  use api <- guild_api.with_api
  let found =
    fixture.new(1)
    |> fixture.with_text(10)
    |> guild_crowd.with_members(100, 300)
  let handle = fixture.started(api, found)
  let asker = fake.start(1)
  let player = fake.start(100)
  assert fake.is_joined(fake.join(asker, handle))
  assert fake.is_joined(fake.join(player, handle))
  guild.send(handle.ref, guild.MemberPresence(online(100, Some(playing))))
  fixture.sync(handle)
  let _ = fake.drain(asker, 100)
  fake.op(
    asker,
    handle,
    session.RequestGuildMembers(
      fixture.to_dynamic(
        json.object([
          #("guild_id", json.string(int.to_string(found.id))),
          #("user_ids", json.array(["100"], json.string)),
          #("presences", json.bool(True)),
        ]),
      ),
    ),
  )
  let assert Some(chunk) = await_raw(asker, "GUILD_MEMBERS_CHUNK", 1000)
  let assert Ok(presences) =
    raw_json.field(raw_json.wrap_string(chunk), "presences")
    |> result.try(raw_json.items)
  let assert [shown] = presences
  assert raw_json.field(shown, "activities") |> result.map(canonical_raw)
    == Ok(bytes(playing))
  fake.stop(asker)
  fake.stop(player)
  fixture.stop(found)
}

pub fn reconcile_notices_an_activity_mismatch_test() {
  let owner = plain_owner(7, False)
  let seen = row.display(row.from_presence(online(7, None), owner))
  let fetched = online(7, Some(playing))
  // What reconcile compares: the presence the owner holds against the row.
  assert row.presence_display(fetched) != seen
  assert row.presence_display(fetched)
    == row.display(row.from_presence(fetched, owner))
  assert row.presence_display(online(7, None)) == seen
  assert row.presence_display(presence.offline(
      user_id(7),
      presence_wire(7, Some(playing)),
    ))
    == row.offline_display()
}

pub fn a_row_turned_back_into_a_presence_keeps_its_activities_test() {
  let owner = plain_owner(7, False)
  let found = row.from_presence(online(7, Some(playing)), owner)
  let back = row.to_presence(found, user_id(7))
  assert raw_json.field(presence.wire(back), "activities")
    |> result.map(canonical_raw)
    == Ok(bytes(playing))
  assert row.same(row.from_presence(back, owner), found)
  assert row.presence_display(back) == row.display(found)
}

// Helpers

fn user_id(value: Int) -> id.UserId {
  let assert Ok(found) = id.user_id(value)
  found
}

fn user_wire(value: Int) -> RawJson {
  raw_json.from_json(json.object([#("id", json.string(int.to_string(value)))]))
}

fn plain_owner(value: Int, restricted: Bool) -> member.Member {
  let wire = user_wire(value)
  member.new(
    user: user.new(id: user_id(value), bot: False, flags: 0, restricted:, wire:),
    nick: None,
    roles: [],
    joined_at_ms: None,
    timed_out_until_ms: None,
    wire:,
  )
}

fn owner_from(user_tree: JsonTree, restricted: Bool) -> member.Member {
  let assert Ok(value) = json_tree.snowflake_field(user_tree, "id")
  let wire = json_tree.to_raw(user_tree)
  member.new(
    user: user.new(id: user_id(value), bot: False, flags: 0, restricted:, wire:),
    nick: None,
    roles: [],
    joined_at_ms: None,
    timed_out_until_ms: None,
    wire:,
  )
}

fn presence_from(
  user_tree: JsonTree,
  status: presence.Status,
  wire: RawJson,
) -> presence.Presence {
  let assert Ok(value) = json_tree.snowflake_field(user_tree, "id")
  presence.new(
    user: user_id(value),
    status:,
    mobile: False,
    afk: False,
    custom_status: None,
    wire:,
  )
}

// A presence as the presence process publishes it (Task 10): its wire
// carries `activities` when `activities` is given.
fn presence_wire(value: Int, activities: Option(String)) -> RawJson {
  let fields = [
    #("user", user_wire(value)),
    #("status", raw_json.wrap_string("\"online\"")),
    #("mobile", raw_json.wrap_string("false")),
    #("afk", raw_json.wrap_string("false")),
    #("custom_status", raw_json.wrap_string("null")),
  ]
  case activities {
    Some(text) ->
      raw_json.object(
        list.append(fields, [#("activities", raw_json.wrap_string(text))]),
      )
    None -> raw_json.object(fields)
  }
}

fn online(value: Int, activities: Option(String)) -> presence.Presence {
  presence.new(
    user: user_id(value),
    status: Online,
    mobile: False,
    afk: False,
    custom_status: None,
    wire: presence_wire(value, activities),
  )
}

fn subscribe_list(found: fake.FakeSession, handle, channel: Int) -> Nil {
  fake.op(
    found,
    handle,
    session.LazyRequest(
      fixture.to_dynamic(
        json.object([
          #(
            "member_list_channels",
            json.object([
              #(
                int.to_string(channel),
                json.preprocessed_array([json.array([0, 99], json.int)]),
              ),
            ]),
          ),
        ]),
      ),
    ),
  )
}

// The next dispatch named `event`, as its raw JSON text.
fn await_raw(
  found: fake.FakeSession,
  event: String,
  wait_ms: Int,
) -> Option(String) {
  case process.receive(found.seen, wait_ms) {
    Error(Nil) -> None
    Ok(fake.Inbox(session.GuildDispatch(_, name, payload, _)))
      | Ok(fake.Inbox(session.Dispatch(name, payload)))
      if name == event
    ->
      bit_array.to_string(raw_json.to_bits(payload))
      |> option.from_result
    Ok(_) -> await_raw(found, event, wait_ms)
  }
}

fn bytes(text: String) -> BitArray {
  canonical_raw(raw_json.wrap_string(text))
}

fn canonical(tree: JsonTree) -> BitArray {
  let assert Ok(found) = json_tree.canonical(tree)
  found
}

fn canonical_raw(raw: RawJson) -> BitArray {
  canonical(json_tree.from_raw(raw))
}

fn canonical_bits(value: BitArray) -> BitArray {
  canonical_raw(raw_json.wrap(value))
}

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)

fn read_tree(path: String) -> JsonTree {
  let assert Ok(found) = read_file(path)
  json_tree.from_raw(raw_json.wrap(found))
}
