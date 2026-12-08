// SPDX-License-Identifier: AGPL-3.0-or-later

// The pure rules of presence activities (spec §4.6): ported one for one from
// the Erlang fork's `presence_activities_tests.erl` (the parsing, merge,
// visibility and RPC cases, under their Erlang names) and
// `game_icons_rpc_fixture_tests.erl`. The op 3 and process cases are Tasks 8
// and 10's; the `payload_*` cases pin here what `visible` decides, and Task 10
// pins the presence object built from it.

import fluxer_gateway/core/id
import fluxer_gateway/core/json_tree.{
  type JsonTree, Array, Float, Int, Null, Object, String,
}
import fluxer_gateway/core/presence.{Dnd, Idle, Invisible, Offline, Online}
import fluxer_gateway/core/raw_json
import fluxer_gateway/fork/activities.{SessionActivities}
import gleam/bit_array
import gleam/dynamic.{type Dynamic}
import gleam/json
import gleam/list
import gleam/result
import gleam/string

const started_at = 1_763_700_000_000

const hash = "3f9c0a7d12e4b8a6"

const cover = "5e1fa0c2b3d4e5f6"

const fork_fixtures = "test/fixtures/fork/"

const game_icons_fixtures = "../packages/constants/fixtures/game_icons/"

// parse_input: what an op 3 or Identify may carry

pub fn null_and_empty_clear_test() {
  assert input(Null) == ok([])
  assert input(Array([])) == ok([])
  assert input(raw("null")) == ok([])
  assert input(raw(" [ ] ")) == ok([])
  assert activities.parse_input(Null) == Ok(activities.none())
  assert activities.is_empty(activities.none())
}

pub fn playing_entry_is_kept_with_known_keys_only_test() {
  let entry =
    playing("Hades")
    |> with("details", String("ignored"))
    |> with("emoji", Int(1))
  assert input(Array([entry])) == ok([playing("Hades")])
  assert input(raw(
      "[{\"details\":\"ignored\",\"type\":0,\"name\":\"Hades\",\"started_at\":1763700000000,\"emoji\":1}]",
    ))
    == ok([playing("Hades")])
}

pub fn other_types_are_dropped_test() {
  let listening =
    Object([
      #("type", Int(2)),
      #("name", String("Song")),
      #("started_at", Int(started_at)),
    ])
  assert input(Array([listening])) == ok([])
}

pub fn more_than_one_entry_is_invalid_test() {
  assert input(Array([playing("A"), playing("B")])) == Error(Nil)
}

pub fn malformed_values_are_invalid_test() {
  let bad = [
    Object([]),
    String("Hades"),
    Array([
      Object([#("name", String("Hades")), #("started_at", Int(started_at))]),
    ]),
    Array([entry(String("0"), String("Hades"), Int(started_at))]),
    Array([Object([#("type", Int(0)), #("started_at", Int(started_at))])]),
    Array([entry(Int(0), String(""), Int(started_at))]),
    Array([entry(Int(0), Int(42), Int(started_at))]),
    Array([entry(Int(0), String("Hades"), String("2026-11-21"))]),
    Array([entry(Int(0), String("Hades"), Float(1.5))]),
    Array([entry(Int(0), String("Hades"), Int(-1))]),
    Array([entry(Int(-1), String("Hades"), Int(started_at))]),
    Array([String("Hades")]),
    raw("{}"),
    raw("\"Hades\""),
    raw("[{\"type\":0.0,\"name\":\"Hades\"}]"),
    raw("[{\"type\":0,\"name\":\"Hades\",\"started_at\":1.5}]"),
    raw("[{\"type\":0,\"name\":\"Hades\""),
    raw("true"),
  ]
  list.each(bad, fn(value) {
    assert input(value) == Error(Nil)
    assert validated(value) == Error(Nil)
  })
}

pub fn started_at_is_optional_test() {
  let entry = Object([#("type", Int(0)), #("name", String("Hades"))])
  assert input(Array([entry])) == ok([entry])
  assert input(Array([with(entry, "started_at", Null)])) == ok([entry])
}

pub fn name_byte_bound_test() {
  let max = string.repeat("a", 384)
  assert input(Array([playing(max)])) == ok([playing(max)])
  assert input(Array([playing(max <> "a")])) == Error(Nil)
  // The bound is in bytes: 128 four-byte characters fit, one more does not.
  let wide = string.repeat("\u{1F3AE}", 96)
  assert input(Array([playing(wide)])) == ok([playing(wide)])
  assert input(Array([playing(wide <> "a")])) == Error(Nil)
}

// steam_app_id: kept on client input when valid, otherwise only the key is
// dropped

pub fn parse_input_keeps_valid_steam_app_id_test() {
  list.each([1, 1_145_360, 4_294_967_295], fn(app_id) {
    let entry = playing("Hades") |> with("steam_app_id", Int(app_id))
    assert input(Array([entry])) == ok([entry])
  })
}

pub fn bad_steam_app_id_drops_only_the_key_test() {
  let bad = [
    Int(0),
    Int(-1),
    Int(4_294_967_296),
    String("1145360"),
    Float(1.5),
    Null,
  ]
  list.each(bad, fn(app_id) {
    let entry = playing("Hades") |> with("steam_app_id", app_id)
    assert input(Array([entry])) == ok([playing("Hades")])
  })
}

pub fn client_icon_is_always_dropped_test() {
  let entry = playing("Hades") |> with("icon", icon(hash))
  assert input(Array([entry])) == ok([playing("Hades")])
  let with_app_id = entry |> with("steam_app_id", Int(1_145_360))
  assert input(Array([with_app_id]))
    == ok([playing("Hades") |> with("steam_app_id", Int(1_145_360))])
}

// parse_validated: the API's answer and what goes into a presence object

pub fn parse_validated_keeps_well_formed_icon_test() {
  let entry = playing("Hades") |> with("icon", icon(hash))
  assert validated(Array([entry])) == ok([entry])
  assert validated(Array([])) == ok([])
  assert validated(Null) == ok([])
}

pub fn parse_validated_drops_bad_icon_only_test() {
  let bad = [
    Object([#("source", String("epic")), #("hash", String(hash))]),
    Object([#("source", String("Steam")), #("hash", String(hash))]),
    icon(string.drop_end(hash, 1)),
    icon(hash <> "0"),
    icon("3F9C0A7D12E4B8A6"),
    icon("3f9c0a7d12e4b8ag"),
    Object([
      #("source", String("steam")),
      #("hash", Array(list.map(string.to_utf_codepoints(hash), codepoint_int))),
    ]),
    Object([#("source", String("steam"))]),
    Object([#("hash", String(hash))]),
    icon(hash) |> with("url", String("https://example.invalid/x.png")),
    String("steam"),
    Array([icon(hash)]),
    Null,
  ]
  list.each(bad, fn(found) {
    let entry = playing("Hades") |> with("icon", found)
    assert validated(Array([entry])) == ok([playing("Hades")])
  })
}

pub fn parse_validated_keeps_a_well_formed_cover_test() {
  let entry =
    playing("Hades") |> with("icon", icon(hash) |> with("cover", String(cover)))
  assert validated(Array([entry])) == ok([entry])
  // A presence object is read with the same parser, so the cover reaches
  // viewers.
  assert visible(Online, False, Array([entry])) == bytes([entry])
}

pub fn parse_validated_drops_a_bad_cover_and_keeps_the_icon_test() {
  let bad = [
    String(string.drop_end(cover, 1)),
    String(cover <> "0"),
    String("5E1FA0C2B3D4E5F6"),
    String("5e1fa0c2b3d4e5fg"),
    String("https://example.invalid/x.png"),
    String(""),
    Array(list.map(string.to_utf_codepoints(cover), codepoint_int)),
    Int(42),
    Null,
    Object([#("hash", String(cover))]),
  ]
  list.each(bad, fn(found) {
    let entry =
      playing("Hades") |> with("icon", icon(hash) |> with("cover", found))
    assert validated(Array([entry]))
      == ok([playing("Hades") |> with("icon", icon(hash))])
  })
}

pub fn parse_validated_never_keeps_a_cover_without_a_valid_icon_test() {
  let entry =
    playing("Hades")
    |> with(
      "icon",
      Object([
        #("source", String("steam")),
        #("hash", String("bad")),
        #("cover", String(cover)),
      ]),
    )
  assert validated(Array([entry])) == ok([playing("Hades")])
  // A client cannot send a cover either.
  let sent =
    playing("Hades") |> with("icon", icon(hash) |> with("cover", String(cover)))
  assert input(Array([sent])) == ok([playing("Hades")])
}

pub fn parse_validated_refuses_what_parse_input_refuses_test() {
  assert validated(String("Hades")) == Error(Nil)
  assert validated(Array([playing("A"), playing("B")])) == Error(Nil)
  assert validated(Array([Object([#("type", Int(0)), #("name", String(""))])]))
    == Error(Nil)
}

pub fn presence_object_never_carries_steam_app_id_test() {
  let both =
    playing("Hades")
    |> with("steam_app_id", Int(1_145_360))
    |> with("icon", icon(hash))
  let shown = playing("Hades") |> with("icon", icon(hash))
  assert validated(Array([both])) == ok([shown])
  assert visible(Online, False, Array([both])) == bytes([shown])
  // What a session stores is its parsed input, app id included; what the
  // merge of the sessions shows never carries it.
  let assert Ok(stored) = activities.parse_input(Array([both]))
  assert string.contains(text(stored), "steam_app_id")
  let merged =
    activities.merge([SessionActivities(Online, stored, 1)])
    |> activities.visible(Online, False, _)
  assert activities.to_bits(merged) == bytes([playing("Hades")])
}

pub fn visible_still_hides_everything_test() {
  let shown = Array([playing("Hades") |> with("icon", icon(hash))])
  assert visible(Offline, False, shown) == bytes([])
  assert visible(Invisible, False, shown) == bytes([])
  assert visible(Online, True, shown) == bytes([])
}

// merge: per session, the most recently set activity of a visible session wins

pub fn merge_without_activities_test() {
  assert activities.merge([]) == activities.none()
  assert activities.merge([session(Online, [], 0)]) == activities.none()
}

pub fn merge_takes_most_recently_set_test() {
  let sessions = [
    session(Online, [playing("Old")], 1),
    session(Idle, [playing("New")], 2),
    session(Dnd, [], 3),
  ]
  assert merged(sessions) == bytes([playing("New")])
  assert merged(list.reverse(sessions)) == bytes([playing("New")])
}

pub fn merge_ignores_invisible_and_offline_sessions_test() {
  let sessions = [
    session(Online, [playing("Shown")], 1),
    session(Invisible, [playing("Hidden")], 2),
    session(Offline, [playing("Resuming")], 3),
  ]
  assert merged(sessions) == bytes([playing("Shown")])
}

pub fn merge_of_only_invisible_sessions_is_empty_test() {
  assert activities.merge([session(Invisible, [playing("Hidden")], 1)])
    == activities.none()
}

// What `visible` gives a presence object: always a list, empty when not
// visible (the presence object itself is Task 10's)

pub fn payload_carries_activities_test() {
  assert visible(Online, False, Array([playing("Hades")]))
    == bytes([playing("Hades")])
}

pub fn payload_hides_activities_when_offline_or_invisible_test() {
  list.each([Offline, Invisible], fn(status) {
    assert visible(status, False, Array([playing("Hades")])) == bytes([])
  })
}

pub fn payload_hides_activities_of_profile_restricted_users_test() {
  list.each([Online, Idle, Dnd], fn(status) {
    assert visible(status, True, Array([playing("Hades")])) == bytes([])
  })
}

pub fn payload_without_activities_has_empty_list_test() {
  assert visible(Idle, False, Null) == bytes([])
  assert raw_json.to_bits(activities.to_raw(activities.none())) == <<"[]">>
}

pub fn payload_from_unknown_shape_is_empty_test() {
  // A value of no known shape never becomes activities, so there is nothing
  // for `visible` to show.
  assert validated(String("junk")) == Error(Nil)
  assert validated(raw("\"junk\"")) == Error(Nil)
}

// RPC request and response

pub fn rpc_request_shape_test() {
  let assert Ok(user) = id.user_id(42)
  let assert Ok(parsed) = activities.parse_input(Array([playing("Hades")]))
  let request = request(user, parsed)
  assert json_tree.field(request, "type") |> result.try(json_tree.string)
    == Ok("validate_activities")
  assert json_tree.field(request, "user_id") |> result.try(json_tree.string)
    == Ok("42")
  assert json_tree.field(request, "activities")
    |> result.try(json_tree.canonical)
    == ok([playing("Hades")])
}

pub fn rpc_response_parsing_test() {
  let answer = Object([#("activities", Array([playing("Hades")]))])
  assert response(answer) == ok([playing("Hades")])
  assert response(Object([#("activities", Array([]))])) == ok([])
  assert response(Object([])) == Error(Nil)
  assert response(Array([])) == Error(Nil)
  assert response(Object([#("activities", String("Hades"))])) == Error(Nil)
}

pub fn rpc_response_keeps_icon_and_drops_steam_app_id_test() {
  let answer =
    playing("Hades")
    |> with("steam_app_id", Int(1_145_360))
    |> with("icon", icon(hash))
  assert response(Object([#("activities", Array([answer]))]))
    == ok([playing("Hades") |> with("icon", icon(hash))])
}

// The `validate_activities` RPC as both sides see it: the JSON files in
// packages/constants/fixtures/game_icons/, which the API's vitest reads too.

pub fn request_fixture_is_what_the_gateway_sends_test() {
  let fixture =
    read_tree(game_icons_fixtures <> "validate_activities_request.json")
  let assert Ok(sent) = json_tree.field(fixture, "activities")
  let assert Ok(parsed) = activities.parse_input(sent)
  let assert Ok(user_number) =
    json_tree.field(fixture, "user_id") |> result.try(json_tree.loose_int)
  let assert Ok(user) = id.user_id(user_number)
  assert json_tree.canonical(request(user, parsed))
    == json_tree.canonical(fixture)
  // The fixture really carries the app id the API resolves.
  assert string.contains(text(parsed), "\"steam_app_id\":1145360")
}

pub fn response_fixture_is_read_with_its_icon_test() {
  let fixture =
    read_tree(game_icons_fixtures <> "validate_activities_response.json")
  assert json_tree.field(fixture, "type") |> result.try(json_tree.string)
    == Ok("validate_activities")
  let assert Ok(data) = json_tree.field(fixture, "data")
  let assert Ok(parsed) = activities.parse_response(json_tree.to_raw(data))
  assert Ok(activities.to_bits(parsed))
    == json_tree.field(data, "activities") |> result.try(json_tree.canonical)
  assert string.contains(text(parsed), "\"source\":\"steam\"")
  // The cover the API answers passes through as it is.
  assert string.contains(text(parsed), "\"cover\":\"" <> cover <> "\"")
  assert !string.contains(text(parsed), "steam_app_id")
}

// Every client fixture: no activities a presence object can carry hold a
// Steam app id, whichever parser read them.

pub fn no_presence_object_carries_steam_app_id_test() {
  let found =
    list.flat_map(activity_fixtures(), fn(name) {
      activity_values(read_tree(fork_fixtures <> name))
    })
  // The fixtures do exercise an app id: the Steam op 3 frame's input keeps it.
  assert list.any(found, fn(value) {
    case activities.parse_input(value) {
      Ok(parsed) -> string.contains(text(parsed), "steam_app_id")
      Error(Nil) -> False
    }
  })
  list.each(found, fn(value) {
    let from_input =
      activities.parse_input(value) |> result.unwrap(activities.none())
    let from_validated =
      activities.parse_validated(value) |> result.unwrap(activities.none())
    list.each([from_input, from_validated], fn(parsed) {
      list.each([Online, Idle, Dnd], fn(status) {
        let shown = text(activities.visible(status, False, parsed))
        assert !string.contains(shown, "steam_app_id")
        assert !string.contains(shown, "1145360")
      })
      assert !string.contains(
        text(
          activities.merge([SessionActivities(Online, parsed, 1)])
          |> activities.visible(Online, False, _),
        ),
        "steam_app_id",
      )
    })
    assert !string.contains(text(from_validated), "steam_app_id")
  })
}

// What the server shows is what the client's presence fixtures hold.
pub fn presence_fixtures_read_as_the_client_expects_test() {
  let same = [
    "presence_update_activity.json",
    "presence_update_activity_and_custom_status.json",
    "presence_update_activity_icon.json",
    "presence_update_activity_icon_and_custom_status.json",
    "presence_update_activity_icon_cover.json",
    "member_list_update_activities.json",
    "ready_presences_activities.json",
  ]
  list.each(same, fn(name) {
    list.each(activity_values(read_tree(fork_fixtures <> name)), fn(value) {
      assert visible(Online, False, value) == canonical(value)
    })
  })
  // An unknown icon source reads as no icon, the activity stands.
  let assert [unknown_source] =
    activity_values(read_tree(
      fork_fixtures <> "presence_update_activity_icon_unknown_source.json",
    ))
  assert visible(Online, False, unknown_source)
    == bytes([playing_named("Example Quest", 1_795_285_800_000)])
  // Every garbage icon reads as none.
  let assert Ok(entries) =
    read_tree(fork_fixtures <> "presence_update_activity_icon_bad.json")
    |> json_tree.field("entries")
    |> result.try(json_tree.items)
  assert entries != []
  list.each(entries, fn(found) {
    assert validated(Array([found]))
      == ok([playing_named("Example Quest", 1_795_285_800_000)])
  })
  // A presence from a newer server with three entries is more than this
  // server ever sends: it reads as invalid, so nothing is shown.
  let assert [many] =
    activity_values(read_tree(
      fork_fixtures <> "presence_update_activity_unknown.json",
    ))
  assert validated(many) == Error(Nil)
  // The op 3 frames: the plain and the empty one parse as they are.
  list.each(
    ["op3_presence_activity.json", "op3_presence_no_activity.json"],
    fn(name) {
      let assert [sent] = activity_values(read_tree(fork_fixtures <> name))
      assert input(sent) == Ok(canonical(sent))
    },
  )
}

pub fn constants_test() {
  assert activities.type_playing() == 0
  assert activities.max_entries() == 1
  assert activities.rpc_kind() == "validate_activities"
}

// Helpers

fn activity_fixtures() -> List(String) {
  [
    "op3_presence_activity.json",
    "op3_presence_activity_steam.json",
    "op3_presence_no_activity.json",
    "presence_update_activity.json",
    "presence_update_activity_and_custom_status.json",
    "presence_update_activity_icon.json",
    "presence_update_activity_icon_and_custom_status.json",
    "presence_update_activity_icon_bad.json",
    "presence_update_activity_icon_cover.json",
    "presence_update_activity_icon_unknown_source.json",
    "presence_update_activity_unknown.json",
    "member_list_update_activities.json",
    "ready_presences_activities.json",
  ]
}

// Every value under an `activities` key, and each garbage-icon entry as a
// one-entry list.
fn activity_values(tree: JsonTree) -> List(JsonTree) {
  case json_tree.deep(tree) {
    Object(fields) ->
      list.flat_map(fields, fn(pair) {
        case pair.0 {
          "activities" -> [pair.1, ..activity_values(pair.1)]
          "entries" ->
            case pair.1 {
              Array(items) -> list.map(items, fn(item) { Array([item]) })
              other -> activity_values(other)
            }
          _ -> activity_values(pair.1)
        }
      })
    Array(items) -> list.flat_map(items, activity_values)
    _ -> []
  }
}

fn input(value: JsonTree) -> Result(BitArray, Nil) {
  activities.parse_input(value) |> result.map(activities.to_bits)
}

fn validated(value: JsonTree) -> Result(BitArray, Nil) {
  activities.parse_validated(value) |> result.map(activities.to_bits)
}

fn response(data: JsonTree) -> Result(BitArray, Nil) {
  activities.parse_response(json_tree.to_raw(data))
  |> result.map(activities.to_bits)
}

// `visible` of what a session stored from the API's answer.
fn visible(status, restricted: Bool, value: JsonTree) -> BitArray {
  let stored =
    activities.parse_validated(value) |> result.unwrap(activities.none())
  activities.to_bits(activities.visible(status, restricted, stored))
}

fn merged(sessions: List(activities.SessionActivities)) -> BitArray {
  activities.to_bits(activities.merge(sessions))
}

fn request(user: id.UserId, parsed: activities.Activities) -> JsonTree {
  json.object([
    #("type", json.string(activities.rpc_kind())),
    ..activities.request_json(user, parsed)
  ])
  |> json.to_string
  |> raw_json.wrap_string
  |> json_tree.from_raw
}

fn session(
  status,
  entries: List(JsonTree),
  seq: Int,
) -> activities.SessionActivities {
  let assert Ok(parsed) = activities.parse_validated(Array(entries))
  SessionActivities(status, parsed, seq)
}

fn ok(entries: List(JsonTree)) -> Result(BitArray, Nil) {
  Ok(bytes(entries))
}

fn bytes(entries: List(JsonTree)) -> BitArray {
  let assert Ok(found) = json_tree.canonical(Array(entries))
  found
}

fn canonical(value: JsonTree) -> BitArray {
  let assert Ok(found) = json_tree.canonical(value)
  found
}

fn text(parsed: activities.Activities) -> String {
  let assert Ok(found) = bit_array.to_string(activities.to_bits(parsed))
  found
}

fn playing(name: String) -> JsonTree {
  playing_named(name, started_at)
}

fn playing_named(name: String, at: Int) -> JsonTree {
  Object([#("type", Int(0)), #("name", String(name)), #("started_at", Int(at))])
}

fn entry(kind: JsonTree, name: JsonTree, at: JsonTree) -> JsonTree {
  Object([#("type", kind), #("name", name), #("started_at", at)])
}

fn icon(value: String) -> JsonTree {
  Object([#("source", String("steam")), #("hash", String(value))])
}

fn with(tree: JsonTree, key: String, value: JsonTree) -> JsonTree {
  let assert Ok(changed) = json_tree.set(tree, key, value)
  changed
}

fn codepoint_int(point: UtfCodepoint) -> JsonTree {
  Int(string.utf_codepoint_to_int(point))
}

fn raw(text: String) -> JsonTree {
  json_tree.from_raw(raw_json.wrap_string(text))
}

@external(erlang, "file", "read_file")
fn read_file(path: String) -> Result(BitArray, Dynamic)

fn read_tree(path: String) -> JsonTree {
  let assert Ok(found) = read_file(path)
  json_tree.from_raw(raw_json.wrap(found))
}
