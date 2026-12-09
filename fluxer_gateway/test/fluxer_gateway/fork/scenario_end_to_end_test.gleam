// SPDX-License-Identifier: AGPL-3.0-or-later

// The fork's features end to end (spec §5): real websocket clients against a
// gateway whose API is the stub, fed with the shared contract fixtures
// (`packages/constants/fixtures/gateway_port/`, which the API's
// `GatewayPortContract.test.ts` reads too) and the client fixtures.
//
// One client identifies with Flaxative's flags (`14 | (1 << 30)`) and a
// Steam activity in its presence, app id included, and sits passive in a
// large community: its session request, its READY, the five fork guild
// events (and not an upstream event gated to live sessions, so it is really
// passive) and `VOICE_CHANNEL_EFFECT_SEND`. A second client, a friend, sees the
// first one's presence (icon and cover, no app id, its `tag`) and then its
// op 3 without an activity. No frame either client receives names a Steam
// app id. (Flaxative itself leaves the app id out of Identify and sends it
// in the one op 3 after READY; `scenario_activities_in_test` covers op 3.)

import fluxer_gateway/core/json_tree.{type JsonTree}
import fluxer_gateway/core/raw_json
import fluxer_gateway/core/session
import fluxer_gateway/nif
import fluxer_gateway/rpc/server
import fluxer_gateway/session/ready.{Build}
import fluxer_gateway/session/seed
import gleam/bit_array
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/process.{type Subject}
import gleam/int
import gleam/json
import gleam/list
import gleam/option.{None, Some}
import gleam/result
import gleam/string
import support/gateway_harness as h
import support/gateway_ws_client as ws
import support/guild_crowd
import support/guild_fixture as fixture

const contract = "../packages/constants/fixtures/gateway_port/"

const guild_tags = "../packages/constants/fixtures/guild_tags/"

const client = "test/fixtures/fork/"

// Flaxative's `IDENTIFY_FLAGS` (`crates/fluxer-proto/src/gateway/identify.rs`).
const flaxative_flags = 1_073_741_838

const guild_events = [
  #("GUILD_SOUNDBOARD_SOUND_CREATE", "guild_soundboard_sound_create.json"),
  #("GUILD_SOUNDBOARD_SOUND_UPDATE", "guild_soundboard_sound_update.json"),
  #("GUILD_SOUNDBOARD_SOUND_DELETE", "guild_soundboard_sound_delete.json"),
  #("GUILD_NAMEPLATES_UPDATE", "guild_nameplates_update.json"),
  #("GUILD_TAG_UPDATE", "guild_tag_update_forked.json"),
]

// Upstream gates it to live sessions; a passive session in a large community
// misses it (`events_test.a_passive_session_still_misses_an_unlisted_event`).
const not_bypassing = "GUILD_EMOJIS_UPDATE"

// The contract's feature cases: READY lists `gateway_features` for each
// session answer the API gives, and neither API key.

pub fn gateway_and_api_agree_on_the_session_feature_keys_test() {
  let cases = feature_cases()
  assert list.map(cases, fn(entry) { entry.name })
    == ["default", "game_icons_at_zero"]
  list.each(cases, fn(entry) {
    list.each([False, True], fn(bot) {
      let fields = ready_of(entry.answer, bot)
      assert !list.contains(
        list.map(fields, fn(pair) { pair.0 }),
        "enabled_gateway_features",
      )
      assert !list.contains(
        list.map(fields, fn(pair) { pair.0 }),
        "disabled_gateway_features",
      )
      assert list.key_find(fields, "gateway_features")
        |> result.try(json_tree.canonical)
        == json_tree.canonical(entry.gateway_features)
    })
  })
}

pub fn flaxative_end_to_end_test_() {
  use <- h.within(90.0)
  let assert Ok(Nil) = nif.load()
  let first = unique_user()
  let second = unique_user()
  let community =
    fixture.new(1)
    |> fixture.with_text(10)
    |> fixture.with_member(first, [])
    |> fixture.with_member(second, [])
    |> guild_crowd.with_members(100, 300)
  let calls = process.new_subject()
  let default = default_case()
  use scenario <- h.run(api(calls, community, first, second, default.answer))

  // The first client: Flaxative's Identify, with a Steam game running.
  let a = h.hello(scenario.gateway.port)
  ws.send_text(
    a,
    identify_text(
      "tok-e2e-first",
      Some(flaxative_flags),
      Some(read_text(client <> "op3_presence_activity_steam.json")),
    ),
  )
  let #(a, ready_a) = await_dispatch(a, fn(t, _) { t == "READY" })
  let recorded = drain(calls, [])

  // The session request carries the contract's keys.
  let assert Ok(request) = session_request(recorded, "tok-e2e-first")
  let wanted = read_tree(contract <> "session_request_unread.json")
  let assert Ok(wanted_fields) = json_tree.fields(wanted)
  assert wanted_fields != []
  list.each(wanted_fields, fn(pair) {
    assert json_tree.field(request, pair.0) |> result.try(json_tree.canonical)
      == json_tree.canonical(pair.1)
  })

  // READY: the nine features (`preset_banners` last), no API key, the read
  // states untouched.
  let ready_keys = json_tree.fields(ready_a) |> result.unwrap([])
  assert list.key_find(ready_keys, "enabled_gateway_features") == Error(Nil)
  assert list.key_find(ready_keys, "disabled_gateway_features") == Error(Nil)
  assert canonical_at(ready_a, ["gateway_features"])
    == json_tree.canonical(default.gateway_features)
  assert list.length(
      json_tree.items(default.gateway_features) |> result.unwrap([]),
    )
    == 9
  assert canonical_at(ready_a, ["read_states"])
    == json_tree.canonical(read_tree(
      client <> "ready_unread_counts_read_states.json",
    ))
  assert in_ready_guilds(ready_a, community.id)

  // The API was asked to validate the Steam activity, app id included.
  let assert [validation] =
    list.filter(recorded, fn(call) { call.0 == "validate_activities" })
  let validation =
    json_tree.deep(json_tree.from_raw(raw_json.wrap(<<validation.1:utf8>>)))
  assert json_tree.field(validation, "user_id") |> result.try(json_tree.string)
    == Ok(int.to_string(first))
  assert canonical_at(validation, ["activities"])
    == canonical_at(read_tree(client <> "op3_presence_activity_steam.json"), [
      "activities",
    ])

  // The second client, a friend of the first, sees its presence.
  let b = h.hello(scenario.gateway.port)
  ws.send_text(b, identify_text("tok-e2e-second", None, None))
  let #(b, ready_b) = await_dispatch(b, fn(t, _) { t == "READY" })
  let assert Ok(request_b) = session_request(drain(calls, []), "tok-e2e-second")
  assert json_tree.field(request_b, "unread_counts_capable") == Error(Nil)
  let assert Ok(seen) = presence_of(ready_b, first)
  assert canonical_at(seen, ["activities"]) == expected_activities()
  assert canonical_at(seen, ["user", "tag"]) == expected_tag()

  // The first client is really passive: an event upstream gates to live
  // sessions, sent before the fork's five, never reaches it.
  assert guild_dispatch(
    community.id,
    not_bypassing,
    "{\"guild_id\":\"" <> int.to_string(community.id) <> "\",\"emojis\":[]}",
  )

  // The five fork guild events reach the passive first client, as the
  // client fixtures.
  list.each(guild_events, fn(pair) {
    assert guild_dispatch(
      community.id,
      pair.0,
      payload_for(pair.1, community.id),
    )
  })
  let fork_names = list.map(guild_events, fn(pair) { pair.0 })
  let #(a, received) =
    await_events(a, [not_bypassing, ..fork_names], fork_names, [])
  assert list.map(received, fn(pair) { pair.0 }) == fork_names
  list.each(list.zip(received, guild_events), fn(both) {
    let #(#(_, data), #(_, name)) = both
    assert json_tree.canonical(data)
      == json_tree.canonical(read_tree_text(payload_for(name, community.id)))
  })

  // The soundboard effect reaches the first client.
  let effect = read_text(client <> "voice_channel_effect_send.json")
  assert presence_dispatch(first, "VOICE_CHANNEL_EFFECT_SEND", effect)
  let #(a, effect_seen) =
    await_dispatch(a, fn(t, _) { t == "VOICE_CHANNEL_EFFECT_SEND" })
  assert json_tree.canonical(effect_seen)
    == json_tree.canonical(read_tree_text(effect))

  // Op 3 without an activity: the friend sees it cleared, tag still worn.
  ws.send_text(
    a,
    "{\"op\":3,\"d\":"
      <> read_text(client <> "op3_presence_no_activity.json")
      <> "}",
  )
  let #(b, update) =
    await_dispatch(b, fn(t, d) {
      t == "PRESENCE_UPDATE"
      && json_tree.path(d, ["user", "id"]) |> result.try(json_tree.string)
      == Ok(int.to_string(first))
    })
  assert canonical_at(update, ["activities"])
    == json_tree.canonical(json_tree.Array([]))
  assert canonical_at(update, ["user", "tag"]) == expected_tag()

  ws.send_close(a, 1000)
  ws.send_close(b, 1000)
  let _ = ws.expect_eof(a, 2000)
  let _ = ws.expect_eof(b, 2000)
  Nil
}

// The stubbed API

type FeatureCase {
  FeatureCase(name: String, answer: JsonTree, gateway_features: JsonTree)
}

fn feature_cases() -> List(FeatureCase) {
  let assert Ok(cases) =
    read_tree(contract <> "session_answer_features.json")
    |> json_tree.field("cases")
    |> result.try(json_tree.items)
  list.map(cases, fn(entry) {
    let assert Ok(name) =
      json_tree.field(entry, "name") |> result.try(json_tree.string)
    let assert Ok(answer) = json_tree.field(entry, "answer")
    let assert Ok(features) = json_tree.field(entry, "gateway_features")
    FeatureCase(name:, answer:, gateway_features: features)
  })
}

fn default_case() -> FeatureCase {
  let assert Ok(found) =
    list.find(feature_cases(), fn(entry) { entry.name == "default" })
  found
}

fn api(
  calls: Subject(#(String, String)),
  community: fixture.Guild,
  first: Int,
  second: Int,
  features: JsonTree,
) -> fn(String, String) -> #(Int, String) {
  fn(kind, body) {
    process.send(calls, #(kind, body))
    case kind {
      "session" -> {
        let token =
          json.parse(body, decode.at(["token"], decode.string))
          |> result.unwrap("")
        case token {
          "tok-e2e-first" -> #(
            200,
            session_reply(first, second, community.id, features, True),
          )
          _ -> #(
            200,
            session_reply(second, first, community.id, features, False),
          )
        }
      }
      "validate_activities" -> #(
        200,
        json.to_string(
          json.object([
            #(
              "data",
              json.object([
                #("activities", json_tree.to_json(validated_activities())),
              ]),
            ),
          ]),
        ),
      )
      "guild_collection" -> guild_reply(community, body)
      _ -> #(200, "{\"data\":{}}")
    }
  }
}

// The session answer of the fork's API: the user (the first one wears the
// shared fixture's tag), the community, the friendship, and the contract's
// feature keys.
fn session_reply(
  me: Int,
  friend: Int,
  guild: Int,
  features: JsonTree,
  first: Bool,
) -> String {
  let read_states = case first {
    True -> read_tree(client <> "ready_unread_counts_read_states.json")
    False -> json_tree.Array([])
  }
  let feature_fields = json_tree.fields(features) |> result.unwrap([])
  json_tree.Object([
    #(
      "data",
      json_tree.Object(list.append(
        [
          #("user", user_tree(me, first)),
          #(
            "guilds",
            json_tree.Array([
              json_tree.Object([#("id", json_tree.String(int.to_string(guild)))]),
            ]),
          ),
          #(
            "relationships",
            json_tree.Array([
              json_tree.Object([
                #("id", json_tree.String(int.to_string(friend))),
                #("type", json_tree.Int(1)),
                #("user", user_tree(friend, !first)),
              ]),
            ]),
          ),
          #("private_channels", json_tree.Array([])),
          #("read_states", read_states),
        ],
        feature_fields,
      )),
    ),
  ])
  |> json_tree.to_json
  |> json.to_string
}

// A user; the first one is the shared `user_with_tag.json` under its id.
fn user_tree(user: Int, tagged: Bool) -> JsonTree {
  case tagged {
    True -> {
      let assert Ok(found) =
        read_tree(guild_tags <> "user_with_tag.json")
        |> json_tree.set("id", json_tree.String(int.to_string(user)))
      found
    }
    False ->
      json_tree.Object([
        #("id", json_tree.String(int.to_string(user))),
        #("username", json_tree.String("friend")),
        #("discriminator", json_tree.String("0002")),
        #("global_name", json_tree.Null),
        #("avatar", json_tree.Null),
        #("flags", json_tree.Int(0)),
      ])
  }
}

fn guild_reply(community: fixture.Guild, body: String) -> #(Int, String) {
  let collection =
    json.parse(body, decode.at(["collection"], decode.string))
    |> result.unwrap("")
  let data = case collection {
    "guild" -> Ok(json.object([#("guild", fixture.guild_json(community))]))
    "roles" -> Ok(json.object([#("roles", fixture.roles_json(community))]))
    "channels" ->
      Ok(
        json.object([
          #("channels", json.preprocessed_array(community.channels)),
          #("thread_only_channels", json.preprocessed_array(community.forums)),
        ]),
      )
    "emojis" -> Ok(json.object([#("emojis", json.preprocessed_array([]))]))
    "stickers" -> Ok(json.object([#("stickers", json.preprocessed_array([]))]))
    "members" ->
      Ok(
        json.object([
          #(
            "members",
            json.preprocessed_array(
              list.map(community.members, fn(pair) { pair.1 }),
            ),
          ),
          #("has_more", json.bool(False)),
          #("next_after_user_id", json.null()),
        ]),
      )
    _ -> Error(Nil)
  }
  case data {
    Ok(data) -> #(200, json.to_string(json.object([#("data", data)])))
    Error(Nil) -> #(404, "{\"code\":\"UNKNOWN_GUILD\"}")
  }
}

// What the API answers for the Steam activity: the client fixture's icon
// and cover, as Flaxative then shows them.
fn validated_activities() -> JsonTree {
  let assert Ok(found) =
    read_tree(client <> "presence_update_activity_icon_cover.json")
    |> json_tree.field("activities")
  found
}

fn expected_activities() -> Result(BitArray, Nil) {
  json_tree.canonical(validated_activities())
}

fn expected_tag() -> Result(BitArray, Nil) {
  read_tree(guild_tags <> "user_with_tag.json")
  |> json_tree.field("tag")
  |> result.try(json_tree.canonical)
}

fn session_request(
  recorded: List(#(String, String)),
  token: String,
) -> Result(JsonTree, Nil) {
  list.find_map(recorded, fn(call) {
    let tree =
      json_tree.deep(json_tree.from_raw(raw_json.wrap(<<call.1:utf8>>)))
    case
      call.0 == "session"
      && json_tree.field(tree, "token") |> result.try(json_tree.string)
      == Ok(token)
    {
      True -> Ok(tree)
      False -> Error(Nil)
    }
  })
}

fn drain(
  calls: Subject(#(String, String)),
  acc: List(#(String, String)),
) -> List(#(String, String)) {
  case process.receive(calls, 0) {
    Ok(call) -> drain(calls, [call, ..acc])
    Error(Nil) -> list.reverse(acc)
  }
}

// The API's RPCs into the gateway

fn guild_dispatch(guild: Int, event: String, data: String) -> Bool {
  rpc_ok(
    server.execute("guild.dispatch", <<
      "{\"guild_id\":\"":utf8,
      int.to_string(guild):utf8,
      "\",\"event\":":utf8,
      json.to_string(json.string(event)):utf8,
      ",\"data\":":utf8,
      data:utf8,
      "}":utf8,
    >>),
  )
}

fn presence_dispatch(user: Int, event: String, data: String) -> Bool {
  rpc_ok(
    server.execute("presence.dispatch", <<
      "{\"user_id\":\"":utf8,
      int.to_string(user):utf8,
      "\",\"event\":":utf8,
      json.to_string(json.string(event)):utf8,
      ",\"data\":":utf8,
      data:utf8,
      "}":utf8,
    >>),
  )
}

fn rpc_ok(reply: String) -> Bool {
  json.parse(reply, decode.at(["ok"], decode.bool)) == Ok(True)
}

// The client side

fn identify_text(
  token: String,
  flags: option.Option(Int),
  presence: option.Option(String),
) -> String {
  let flags = case flags {
    Some(value) -> ",\"flags\":" <> int.to_string(value)
    None -> ""
  }
  let presence = case presence {
    Some(text) -> ",\"presence\":" <> text
    None -> ""
  }
  "{\"op\":2,\"d\":{\"token\":"
  <> json.to_string(json.string(token))
  <> ",\"properties\":{\"os\":\"linux\",\"browser\":\"Flaxative\",\"device\":\"\"}"
  <> flags
  <> presence
  <> "}}"
}

// The next dispatch `matches` accepts, as a tree of its `d`. Every text
// frame read on the way is checked for a Steam app id.
fn await_dispatch(
  socket: ws.Client,
  matches: fn(String, JsonTree) -> Bool,
) -> #(ws.Client, JsonTree) {
  let #(socket, text) = next_text(socket)
  let tree = json_tree.deep(json_tree.from_raw(raw_json.wrap(<<text:utf8>>)))
  let name = json_tree.field(tree, "t") |> result.try(json_tree.string)
  let data = json_tree.field(tree, "d") |> result.unwrap(json_tree.Null)
  case name {
    Ok(name) ->
      case matches(name, data) {
        True -> #(socket, data)
        False -> await_dispatch(socket, matches)
      }
    Error(Nil) -> await_dispatch(socket, matches)
  }
}

// The dispatches named in `names`, in the order they arrive, until each of
// `until` has come.
fn await_events(
  socket: ws.Client,
  names: List(String),
  until: List(String),
  acc: List(#(String, JsonTree)),
) -> #(ws.Client, List(#(String, JsonTree))) {
  let seen = list.map(acc, fn(pair) { pair.0 })
  case list.all(until, list.contains(seen, _)) {
    True -> #(socket, list.reverse(acc))
    False -> {
      let #(socket, text) = next_text(socket)
      let tree =
        json_tree.deep(json_tree.from_raw(raw_json.wrap(<<text:utf8>>)))
      case json_tree.field(tree, "t") |> result.try(json_tree.string) {
        Ok(name) ->
          case list.contains(names, name) {
            True -> {
              let data =
                json_tree.field(tree, "d") |> result.unwrap(json_tree.Null)
              await_events(socket, names, until, [#(name, data), ..acc])
            }
            False -> await_events(socket, names, until, acc)
          }
        Error(Nil) -> await_events(socket, names, until, acc)
      }
    }
  }
}

fn next_text(socket: ws.Client) -> #(ws.Client, String) {
  case ws.next(socket, 8000) {
    #(socket, ws.Text(text)) -> {
      assert !string.contains(text, "steam_app_id")
      #(socket, text)
    }
    #(socket, ws.Ping(_)) | #(socket, ws.Pong(_)) -> next_text(socket)
    #(_, other) -> panic as { "no text frame: " <> string.inspect(other) }
  }
}

fn in_ready_guilds(ready: JsonTree, guild: Int) -> Bool {
  json_tree.field(ready, "guilds")
  |> result.try(json_tree.items)
  |> result.unwrap([])
  |> list.any(fn(entry) {
    json_tree.field(entry, "id") |> result.try(json_tree.string)
    == Ok(int.to_string(guild))
    && json_tree.field(entry, "unavailable") |> result.try(json_tree.bool)
    != Ok(True)
  })
}

fn presence_of(ready: JsonTree, user: Int) -> Result(JsonTree, Nil) {
  json_tree.field(ready, "presences")
  |> result.try(json_tree.items)
  |> result.try(
    list.find(_, fn(entry) {
      json_tree.path(entry, ["user", "id"]) |> result.try(json_tree.string)
      == Ok(int.to_string(user))
    }),
  )
}

// READY's fields for a session answer carrying `features`.
fn ready_of(features: JsonTree, bot: Bool) -> List(#(String, JsonTree)) {
  let assert Ok(Nil) = nif.load()
  let answer =
    json_tree.Object(list.append(
      [
        #(
          "user",
          json_tree.Object([
            #("id", json_tree.String("123456789012345678")),
            #("username", json_tree.String("u")),
            #("bot", json_tree.Bool(bot)),
          ]),
        ),
        #("read_states", json_tree.Array([])),
      ],
      json_tree.fields(features) |> result.unwrap([]),
    ))
    |> json_tree.to_json
    |> json.to_string
  let assert Ok(found) =
    seed.from_api(session.new_session_id(), identify(), 1, <<answer:utf8>>)
  let assert Some(data) = found.ready
  let built =
    ready.assemble(Build(
      data:,
      session_id: "abc",
      version: 1,
      shard: None,
      bot:,
      staff: False,
      guilds: [],
      collected: [],
      presences: [],
      timings: None,
    ))
  json_tree.deep(json_tree.from_raw(built.payload))
  |> json_tree.fields
  |> result.unwrap([])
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

// Fixtures

fn unique_user() -> Int {
  100_000_000_000_000_000 + int.random(800_000_000_000_000_000)
}

fn canonical_at(tree: JsonTree, keys: List(String)) -> Result(BitArray, Nil) {
  json_tree.path(tree, keys) |> result.try(json_tree.canonical)
}

/// The fixture as the API would send it for `guild`: its guild id, wherever
/// it appears, becomes the test guild's.
fn payload_for(name: String, guild: Int) -> String {
  let text = read_text(client <> name)
  let assert Ok(found) =
    read_tree_text(text)
    |> json_tree.field("guild_id")
    |> result.try(json_tree.string)
  string.replace(
    text,
    "\"" <> found <> "\"",
    "\"" <> int.to_string(guild) <> "\"",
  )
}

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)

fn read_text(path: String) -> String {
  let assert Ok(bytes) = read_file(path)
  let assert Ok(text) = bit_array.to_string(bytes)
  text
}

fn read_tree(path: String) -> JsonTree {
  read_tree_text(read_text(path))
}

fn read_tree_text(text: String) -> JsonTree {
  json_tree.deep(json_tree.from_raw(raw_json.wrap(<<text:utf8>>)))
}
