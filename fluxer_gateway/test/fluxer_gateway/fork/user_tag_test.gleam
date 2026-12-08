// SPDX-License-Identifier: AGPL-3.0-or-later

// `tag` on users (spec §4.5): the community tag a user wears, on READY
// `users` (members, relationships, DM recipients), presence users and member
// copies. Only its known keys go out; a user others receive never carries
// `"tag": null`; a restricted profile shows none; an update without the key
// keeps the held tag. The JSON files are the shared fixtures in
// `packages/constants/fixtures/guild_tags/`, which the client vendors.

import fluxer_gateway/core/guild_create
import fluxer_gateway/core/id
import fluxer_gateway/core/json_tree
import fluxer_gateway/core/member
import fluxer_gateway/core/presence.{Online}
import fluxer_gateway/core/raw_json.{type RawJson}
import fluxer_gateway/core/session.{SessionRef}
import fluxer_gateway/fork/user_tag.{Absent, Off, Worn}
import fluxer_gateway/guild/data/decode as data_decode
import fluxer_gateway/guild/members
import fluxer_gateway/guild/user_data
import fluxer_gateway/handoff/codec
import fluxer_gateway/nif
import fluxer_gateway/presence/dispatch_id
import fluxer_gateway/presence/event
import fluxer_gateway/presence/handoff/codec as presence_codec
import fluxer_gateway/presence/id_set
import fluxer_gateway/presence/profile.{type Profile}
import fluxer_gateway/presence/protocol
import fluxer_gateway/presence/push_buffer
import fluxer_gateway/presence/state.{type Effect, type State}
import fluxer_gateway/presence/version
import fluxer_gateway/session/ready.{Build}
import fluxer_gateway/session/seed
import fluxer_gateway/util/decode as id_decode
import gleam/bit_array
import gleam/dict
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/charlist.{type Charlist}
import gleam/erlang/process
import gleam/json
import gleam/list
import gleam/option.{None, Some}
import gleam/result

const guild_id = 1_530_000_000_000_000_001

const user_id = 1_530_000_000_000_000_010

// --- normalize -------------------------------------------------------------

pub fn keeps_a_well_formed_tag_test() {
  let user = fixture("user_with_tag.json")
  let expected = tag_in(user)
  let assert Ok(raw) = raw_json.field(raw_json.wrap(user), "tag")
  let assert Worn(bytes) = user_tag.normalize(raw)
  assert parse(bytes) == expected
  // A tag without a badge gets `"badge": null`.
  let assert Worn(bare) =
    user_tag.normalize(raw_json.wrap_string(
      "{\"text\":\"CUBE\",\"guild_id\":\"1\"}",
    ))
  assert parse(bare)
    == parse(<<"{\"guild_id\":\"1\",\"text\":\"CUBE\",\"badge\":null}">>)
  // READY `users`, the presence user, the member's partial user.
  assert tag_in(partial_user(user)) == expected
  assert tag_in(profile.wire(profile_of(user))) == expected
  assert tag_in(ready_member_user(fixture("member_with_tag.json"))) == expected
}

pub fn drops_unknown_keys_and_malformed_tags_test() {
  let bad = [
    "\"CUBE\"", "42", "true", "[]", "{\"text\":\"CUBE\"}",
    "{\"guild_id\":1,\"text\":\"A\"}",
    "{\"guild_id\":\"1\",\"text\":\"A\",\"badge\":\"x\"}",
  ]
  list.each(bad, fn(value) {
    assert user_tag.normalize(raw_json.wrap_string(value)) == Absent
    let user = with_tag(value)
    assert !has_tag(partial_user(user))
    assert !has_tag(profile.wire(profile_of(user)))
  })
  let extra =
    "{\"guild_id\":\"1\",\"text\":\"A\",\"badge\":{\"emoji_name\":\"x\",\"secret\":1},\"invite_code\":\"leak\"}"
  let expected =
    parse(<<
      "{\"guild_id\":\"1\",\"text\":\"A\",\"badge\":{\"emoji_name\":\"x\"}}",
    >>)
  let assert Worn(bytes) = user_tag.normalize(raw_json.wrap_string(extra))
  assert parse(bytes) == expected
  assert tag_in(partial_user(with_tag(extra))) == expected
  assert tag_in(profile.wire(profile_of(with_tag(extra)))) == expected
}

pub fn absent_stays_absent_test() {
  let user = without_tag()
  assert !has_tag(partial_user(user))
  assert !has_tag(profile.wire(profile_of(user)))
  assert !list.any(profile.fields(profile_of(user)), fn(pair) {
    pair.0 == profile.Tag
  })
  assert user_tag.normalize(raw_json.null()) == Off
}

// --- member copies -----------------------------------------------------------

pub fn null_tag_takes_it_off_member_copies_test() {
  // By message author: the GUILD_MEMBER_UPDATE and the stored member have no
  // `tag` key; another null for the now bare member is no change.
  let #(guild, table) = setup()
  let assert Some(update) =
    user_data.refresh_author(
      table,
      guild,
      "MESSAGE_CREATE",
      message(with_tag("null")),
    )
  assert !member_update_has_tag(update)
  assert member_update_username(update) == Ok("ada")
  assert !has_tag(stored_user(table))
  assert user_data.refresh_author(
      table,
      guild,
      "MESSAGE_CREATE",
      message(with_tag("null")),
    )
    == None
  // By user update: the presence's user (whole, so no key is none).
  let #(guild, table) = setup()
  let wire = profile.wire(profile_of(with_tag("null")))
  assert !has_tag(wire)
  let assert Some(update) = user_data.refresh_user(table, guild, wire)
  assert !member_update_has_tag(update)
  assert !has_tag(stored_user(table))
  assert user_data.refresh_user(table, guild, wire) == None
}

pub fn update_without_the_key_keeps_the_tag_test() {
  let tag = tag_in(fixture("user_with_tag.json"))
  let renamed = renamed_without_tag()
  // The presence keeps the held tag.
  let change =
    profile.apply_update(
      profile_of(fixture("user_with_tag.json")),
      profile_of(renamed),
    )
  assert change.differs
  assert tag_in(profile.wire(change.profile)) == tag
  assert global_name(profile.wire(change.profile)) == Ok("Ada L")
  // A null still takes it off.
  let off =
    profile.apply_update(
      profile_of(fixture("user_with_tag.json")),
      profile_of(with_tag("null")),
    )
  assert off.differs
  assert !has_tag(profile.wire(off.profile))
  // A member copy, refreshed by a message author without the key.
  let #(guild, table) = setup()
  let assert Some(update) =
    user_data.refresh_author(table, guild, "MESSAGE_CREATE", message(renamed))
  assert member_update_tag(update) == Ok(tag)
  assert tag_in(stored_user(table)) == tag
  assert global_name(stored_user(table)) == Ok("Ada L")
}

pub fn an_update_saying_null_to_a_bare_profile_is_no_change_test() {
  let change =
    profile.apply_update(
      profile_of(without_tag()),
      profile_of(with_tag("null")),
    )
  assert !change.differs
  assert !has_tag(profile.wire(change.profile))
}

pub fn restricted_profile_shows_no_tag_test() {
  let user = restricted()
  // The presence user.
  assert !has_tag(profile.wire(profile_of(user)))
  // READY `users`, from a member and from a relationship.
  assert !has_tag(partial_user(user))
  let member =
    bit_array.concat([<<"{\"user\":":utf8>>, user, <<",\"roles\":[]}":utf8>>])
  assert !has_tag(ready_member_user(member))
  // Member copies: a restricted author takes the held tag off.
  let #(guild, table) = setup()
  let assert Some(update) =
    user_data.refresh_author(table, guild, "MESSAGE_CREATE", message(user))
  assert !member_update_has_tag(update)
  assert !has_tag(stored_user(table))
  // And so does the restricted presence's user.
  let #(guild, table) = setup()
  let assert Some(update) =
    user_data.refresh_user(table, guild, profile.wire(profile_of(user)))
  assert !member_update_has_tag(update)
  // A profile that becomes restricted loses its tag.
  let change =
    profile.apply_update(
      profile_of(fixture("user_with_tag.json")),
      profile_of(user),
    )
  assert change.restriction_changed
  assert !has_tag(profile.wire(change.profile))
}

pub fn a_tag_change_alone_publishes_test() {
  let user = fixture("user_with_tag.json")
  let edited =
    with_tag(
      "{\"guild_id\":\"1530000000000000001\",\"text\":\"NEW\",\"badge\":null}",
    )
  let change = profile.apply_update(profile_of(user), profile_of(edited))
  assert change.differs
  assert !change.restriction_changed
  // Through the presence: the PRESENCE_UPDATE carries the new tag.
  let #(machine, _) = start(profile_of(user))
  let #(machine, _) = connect(machine)
  let #(machine, effects) = user_update(machine, profile_of(edited))
  let assert [outgoing] = fanouts(effects)
  assert tag_text(outgoing.user_wire) == Ok("NEW")
  // The same tag again publishes nothing.
  let #(_, effects) = user_update(machine, profile_of(edited))
  assert fanouts(effects) == []
  // A member copy counts it as a change too.
  let #(guild, table) = setup()
  let assert Some(update) =
    user_data.refresh_author(table, guild, "MESSAGE_CREATE", message(edited))
  assert result.try(member_update_tag(update), fn(tag) {
      decode.run(tag, decode.at(["text"], decode.string))
      |> result.replace_error(Nil)
    })
    == Ok("NEW")
  // A tag put on, for a member who wore none.
  let #(guild, table) = setup_with(without_tag())
  let assert Some(_) =
    user_data.refresh_author(table, guild, "MESSAGE_CREATE", message(user))
  assert tag_in(stored_user(table)) == tag_in(user)
}

pub fn no_user_others_receive_has_a_null_tag_test() {
  let user = with_tag("null")
  assert !has_tag(partial_user(user))
  assert !has_tag(profile.wire(profile_of(user)))
  // The `null` is kept on the presence (it said "none") but never sent.
  assert list.key_find(profile.fields(profile_of(user)), profile.Tag)
    == Ok(<<"null":utf8>>)
  // A stored member user that arrived with `"tag": null` loses it on refresh.
  let #(guild, table) = setup_with(with_tag("null"))
  let assert Some(update) =
    user_data.refresh_author(
      table,
      guild,
      "MESSAGE_CREATE",
      message(renamed(with_tag("null"))),
    )
  assert !member_update_has_tag(update)
  assert !has_tag(stored_user(table))
}

pub fn dm_recipients_and_relationship_users_keep_the_tag_test() {
  let assert Ok(Nil) = nif.load()
  let friend = fixture("user_with_tag.json")
  let recipient =
    bit_array.concat([
      <<"{\"id\":\"1530000000000000011\",\"username\":\"bo\",\"tag\":":utf8>>,
      <<
        "{\"guild_id\":\"1530000000000000001\",\"text\":\"DM\",\"badge\":null}}":utf8,
      >>,
    ])
  let answer =
    bit_array.concat([
      <<
        "{\"user\":{\"id\":\"1530000000000000099\",\"username\":\"me\",\"tag\":null},":utf8,
      >>,
      <<
        "\"relationships\":[{\"id\":\"1530000000000000010\",\"type\":1,\"user\":":utf8,
      >>,
      friend,
      <<
        "}],\"private_channels\":[{\"id\":\"1530000000000000500\",\"type\":1,\"recipient_ids\":[\"1530000000000000011\"],\"recipients\":[":utf8,
      >>,
      recipient,
      <<"]}],\"read_states\":[]}":utf8>>,
    ])
  let fields = ready_payload(answer)
  let assert Ok(users) = dict.get(fields, "users")
  let assert Ok(users) = decode.run(users, decode.list(decode.dynamic))
  let by_id =
    list.filter_map(users, fn(found) {
      decode.run(found, decode.at(["id"], decode.string))
      |> result.map(fn(found_id) { #(found_id, found) })
      |> result.replace_error(Nil)
    })
  let assert Ok(friend_user) = list.key_find(by_id, "1530000000000000010")
  assert decode.run(friend_user, decode.at(["tag"], decode.dynamic))
    == Ok(tag_in(friend))
  let assert Ok(dm_user) = list.key_find(by_id, "1530000000000000011")
  assert decode.run(dm_user, decode.at(["tag", "text"], decode.string))
    == Ok("DM")
  // The session's own READY `user` passes through as the API sent it.
  let assert Ok(own) = dict.get(fields, "user")
  assert decode.run(own, decode.at(["tag"], decode.optional(decode.string)))
    == Ok(None)
}

pub fn the_tag_field_round_trips_by_name_test() {
  assert profile.name_of(profile.Tag) == "tag"
  assert profile.field_named("tag") == Ok(profile.Tag)
  // The presence handoff stores profile fields by name.
  let held = profile_of(fixture("user_with_tag.json"))
  let input =
    protocol.UserDispatch(
      dispatch_id.mint(),
      "USER_UPDATE",
      raw_json.wrap(<<"{}":utf8>>),
      protocol.UserUpdate(held),
    )
  let assert Ok(bytes) = codec.encode(presence_codec.inbox(), input, 1, 3)
  let assert Ok(#(_, decoded)) = codec.decode(presence_codec.inbox(), bytes)
  assert decoded == input
  let off = profile_of(with_tag("null"))
  let input =
    protocol.UserDispatch(
      dispatch_id.mint(),
      "USER_UPDATE",
      raw_json.wrap(<<"{}":utf8>>),
      protocol.UserUpdate(off),
    )
  let assert Ok(bytes) = codec.encode(presence_codec.inbox(), input, 1, 3)
  let assert Ok(#(_, decoded)) = codec.decode(presence_codec.inbox(), bytes)
  assert decoded == input
}

// --- helpers -------------------------------------------------------------------

fn fixture(name: String) -> BitArray {
  let assert Ok(dir) = find_up(".", 8)
  let assert Ok(bytes) = read_file(dir <> "/guild_tags/" <> name)
  bytes
}

fn find_up(base: String, left: Int) -> Result(String, Nil) {
  let candidate = base <> "/packages/constants/fixtures"
  case is_dir(charlist.from_string(candidate)), left {
    True, _ -> Ok(candidate)
    False, 0 -> Error(Nil)
    False, _ -> find_up(base <> "/..", left - 1)
  }
}

@external(erlang, "filelib", "is_dir")
fn is_dir(path: Charlist) -> Bool

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)

fn parse(bytes: BitArray) -> Dynamic {
  let assert Ok(value) = id_decode.decode_json(bytes)
  value
}

fn tag_in(user: BitArray) -> Dynamic {
  let assert Ok(tag) =
    decode.run(parse(user), decode.at(["tag"], decode.dynamic))
  tag
}

fn has_tag(user: BitArray) -> Bool {
  result.is_ok(decode.run(parse(user), decode.at(["tag"], decode.dynamic)))
}

fn tag_text(user: BitArray) -> Result(String, Nil) {
  decode.run(parse(user), decode.at(["tag", "text"], decode.string))
  |> result.replace_error(Nil)
}

fn global_name(user: BitArray) -> Result(String, Nil) {
  decode.run(parse(user), decode.at(["global_name"], decode.string))
  |> result.replace_error(Nil)
}

fn fields_of(user: BitArray) -> List(#(String, RawJson)) {
  let assert Ok(fields) = raw_json.fields(raw_json.wrap(user))
  fields
}

// The user_with_tag fixture with its `tag` value replaced.
fn with_tag(value: String) -> BitArray {
  fields_of(fixture("user_with_tag.json"))
  |> list.key_set("tag", raw_json.wrap_string(value))
  |> raw_json.object
  |> raw_json.to_bits
}

fn without_tag() -> BitArray {
  fields_of(fixture("user_with_tag.json"))
  |> list.filter(fn(pair) { pair.0 != "tag" })
  |> raw_json.object
  |> raw_json.to_bits
}

fn renamed(user: BitArray) -> BitArray {
  fields_of(user)
  |> list.key_set("global_name", raw_json.wrap_string("\"Ada L\""))
  |> raw_json.object
  |> raw_json.to_bits
}

fn renamed_without_tag() -> BitArray {
  renamed(without_tag())
}

fn restricted() -> BitArray {
  fields_of(fixture("user_with_tag.json"))
  |> list.append([#("profile_restricted", raw_json.wrap_string("true"))])
  |> raw_json.object
  |> raw_json.to_bits
}

fn partial_user(user: BitArray) -> BitArray {
  let assert Ok(#(_, partial)) = guild_create.partial_user(fields_of(user))
  raw_json.to_bits(partial)
}

fn profile_of(user: BitArray) -> Profile {
  let assert Ok(fields) =
    json_tree.fields(json_tree.from_raw(raw_json.wrap(user)))
  profile.from_fields(fields)
}

// The partial user READY's `users` gets for a GUILD_CREATE member.
fn ready_member_user(member: BitArray) -> BitArray {
  let assert Ok(guild) = id.guild_id(guild_id)
  let wire =
    bit_array.concat([
      <<"{\"id\":\"1530000000000000001\",\"members\":[":utf8>>,
      member,
      <<"]}":utf8>>,
    ])
  let assert guild_create.Available(_, body) =
    guild_create.from_wire(guild, raw_json.wrap(wire))
  let assert [#(_, partial)] = guild_create.ready(body).users
  raw_json.to_bits(partial)
}

fn setup() -> #(id.GuildId, members.MembersTable) {
  setup_with(fixture("user_with_tag.json"))
}

// A community holding one member: the member_with_tag fixture, its user
// replaced by `user`.
fn setup_with(user: BitArray) -> #(id.GuildId, members.MembersTable) {
  let member =
    fields_of(fixture("member_with_tag.json"))
    |> list.key_set("user", raw_json.wrap(user))
    |> raw_json.object
  let collected =
    dict.from_list([
      #(
        "guild",
        whole(
          "{\"id\":\"1530000000000000001\",\"owner_id\":\"1530000000000000099\"}",
        ),
      ),
      #(
        "roles",
        whole(
          "[{\"id\":\"1530000000000000001\",\"permissions\":\"0\",\"position\":0}]",
        ),
      ),
      #("channels", whole("[]")),
      #(
        "members",
        data_decode.Whole(raw_json.to_bits(raw_json.array([member]))),
      ),
    ])
  let assert Ok(guild) = id.guild_id(guild_id)
  let assert Ok(loaded) = data_decode.collections(guild, collected)
  let table = members.new(None)
  members.put_many(table, loaded.members)
  #(guild, table)
}

fn whole(text: String) -> data_decode.Collection {
  data_decode.Whole(<<text:utf8>>)
}

fn message(author: BitArray) -> Dynamic {
  parse(
    bit_array.concat([
      <<"{\"id\":\"9\",\"channel_id\":\"5\",\"author\":":utf8>>,
      author,
      <<"}":utf8>>,
    ]),
  )
}

fn stored_user(table: members.MembersTable) -> BitArray {
  let assert Ok(user) = id.user_id(user_id)
  let assert Some(row) = members.get(table, user)
  let assert Ok(user) = raw_json.field(member.wire(row), "user")
  raw_json.to_bits(user)
}

fn member_update_tag(update: Dynamic) -> Result(Dynamic, Nil) {
  decode.run(update, decode.at(["user", "tag"], decode.dynamic))
  |> result.replace_error(Nil)
}

fn member_update_has_tag(update: Dynamic) -> Bool {
  result.is_ok(member_update_tag(update))
}

fn member_update_username(update: Dynamic) -> Result(String, Nil) {
  decode.run(update, decode.at(["user", "username"], decode.string))
  |> result.replace_error(Nil)
}

// The presence state machine, as `presence/state_test.gleam` drives it.
fn start(held: Profile) -> #(State(Int), List(Effect(Int))) {
  state.init(
    protocol.StartRequest(
      user: user_id,
      profile: held,
      custom_status: None,
      settings_invisible: False,
      guilds: id_set.empty(),
      targets: id_set.empty(),
      push_limits: push_buffer.default_limits(),
      carried: None,
    ),
    version.new_epoch(),
    [],
    0,
  )
}

fn connect(machine: State(Int)) -> #(State(Int), List(Effect(Int))) {
  let assert Ok(user) = id.user_id(user_id)
  let assert Ok(session_id) =
    session.session_id_from_string("0000000000000000000000000000000a")
  state.handle(
    machine,
    protocol.Connect(
      protocol.ConnectRequest(
        session: SessionRef(id: session_id, user:, inbox: process.new_subject()),
        status: Online,
        afk: False,
        mobile: False,
        guilds: id_set.empty(),
        targets: id_set.empty(),
        monitor: 10,
      ),
      process.new_subject(),
    ),
    1000,
  )
}

fn user_update(
  machine: State(Int),
  updated: Profile,
) -> #(State(Int), List(Effect(Int))) {
  state.handle(
    machine,
    protocol.UserDispatch(
      dispatch_id.mint(),
      "USER_UPDATE",
      raw_json.wrap(<<"{}":utf8>>),
      protocol.UserUpdate(updated),
    ),
    2000,
  )
}

fn fanouts(effects: List(Effect(Int))) -> List(event.PresenceEvent) {
  list.filter_map(effects, fn(effect) {
    case effect {
      state.Fanout(outgoing) -> Ok(outgoing)
      _ -> Error(Nil)
    }
  })
}

fn identify() -> session.Identify {
  session.Identify(
    token: "token",
    properties: session.ClientProperties(os: "", browser: "", device: ""),
    shard: None,
    presence: None,
    flags: session.no_flags(),
    ignored_events: [],
    initial_guild_id: None,
    e2ee_capable: False,
    mobile: False,
    latitude: None,
    longitude: None,
  )
}

fn ready_payload(answer: BitArray) -> dict.Dict(String, Dynamic) {
  let assert Ok(found) =
    seed.from_api(session.new_session_id(), identify(), 1, answer)
  let assert Some(data) = found.ready
  let built =
    ready.assemble(Build(
      data:,
      session_id: "abc",
      version: 1,
      shard: None,
      bot: False,
      staff: False,
      guilds: [],
      collected: [],
      presences: [],
      timings: None,
    ))
  let assert Ok(fields) =
    json.parse_bits(
      raw_json.to_bits(built.payload),
      decode.dict(decode.string, decode.dynamic),
    )
  fields
}
