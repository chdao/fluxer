// SPDX-License-Identifier: AGPL-3.0-or-later

// Crash reports name the process (for a socket, a session or a presence, the
// user): the fork's primary logger filter takes every Steam app id out of
// them before any handler formats one (spec §4.7). The intent of the Erlang
// gateway's `presence_crash_report_filter_tests` and
// `format_status_redacts_activities`, on Gleam processes.

import fluxer_gateway/core/json_tree
import fluxer_gateway/core/raw_json
import fluxer_gateway/fork/activities
import fluxer_gateway/fork/redact
import gleam/bytes_tree
import gleam/dynamic.{type Dynamic}
import gleam/dynamic/decode
import gleam/erlang/atom.{type Atom}
import gleam/erlang/process.{type Pid, type Subject}
import gleam/list
import gleam/option.{type Option, None, Some}
import gleam/otp/actor
import gleam/otp/static_supervisor as supervisor
import gleam/otp/supervision
import gleam/result
import gleam/string

const app_id = 1_145_360

const app_id_text = "1145360"

const frame =
  "{\"op\":3,\"d\":{\"status\":\"online\",\"activities\":[{\"type\":0,\"name\":\"Hades\",\"steam_app_id\":1145360}]}}"

// Terms as logger and the decoded frames have them.

@external(erlang, "gleam_stdlib", "identity")
fn to_dynamic(value: a) -> Dynamic

@external(erlang, "erlang", "put")
fn put(key: Atom, value: Dynamic) -> Dynamic

@external(erlang, "erlang", "send")
fn send_raw(to: Pid, message: Dynamic) -> Dynamic

@external(erlang, "sys", "get_status")
fn get_status(pid: Pid) -> Dynamic

fn a(name: String) -> Dynamic {
  atom.to_dynamic(atom.create(name))
}

fn object(fields: List(#(String, Dynamic))) -> Dynamic {
  fields
  |> list.map(fn(field) { #(dynamic.string(field.0), field.1) })
  |> dynamic.properties
}

fn record(fields: List(#(String, Dynamic))) -> Dynamic {
  fields
  |> list.map(fn(field) { #(a(field.0), field.1) })
  |> dynamic.properties
}

fn activity() -> Dynamic {
  object([
    #("type", dynamic.int(0)),
    #("name", dynamic.string("Hades")),
    #("steam_app_id", dynamic.int(app_id)),
  ])
}

// What the session receives for an op 3 frame (`codec.route`).
fn op3() -> Dynamic {
  to_dynamic(#(
    atom.create("presence_update"),
    object([
      #("status", dynamic.string("online")),
      #("activities", dynamic.list([activity()])),
    ]),
  ))
}

fn leaks(term: Dynamic) -> Bool {
  string.contains(string.inspect(term), app_id_text)
}

fn crash_event() -> Dynamic {
  let info =
    dynamic.list([
      to_dynamic(#(
        atom.create("initial_call"),
        #(atom.create("session"), atom.create("init"), 1),
      )),
      to_dynamic(#(atom.create("pid"), process.self())),
      to_dynamic(#(
        atom.create("error_info"),
        #(atom.create("error"), atom.create("function_clause"), [
          #(
            atom.create("fluxer_gateway@fork@activities"),
            atom.create("parse_input"),
            [activity()],
            dynamic.list([]),
          ),
        ]),
      )),
      to_dynamic(
        #(atom.create("messages"), [
          op3(),
          to_dynamic(#(atom.create("frame"), frame)),
        ]),
      ),
      to_dynamic(
        #(atom.create("dictionary"), [
          #(a("last_activity"), activity()),
          #(a("session_id"), dynamic.string("s1")),
        ]),
      ),
      to_dynamic(#(atom.create("status"), atom.create("running"))),
    ])
  record([
    #("level", a("error")),
    #(
      "msg",
      to_dynamic(#(
        atom.create("report"),
        record([
          #(
            "label",
            to_dynamic(#(atom.create("proc_lib"), atom.create("crash"))),
          ),
          #("report", dynamic.list([info, dynamic.list([])])),
        ]),
      )),
    ),
    #("meta", record([#("time", dynamic.int(1))])),
  ])
}

fn report_info(event: Dynamic) -> List(#(Atom, Dynamic)) {
  let entry = {
    use key <- decode.field(0, atom.decoder())
    use value <- decode.field(1, decode.dynamic)
    decode.success(#(key, value))
  }
  let assert Ok([info, _]) =
    decode.run(
      event,
      decode.at(
        [atom.create("msg")],
        decode.at(
          [1],
          decode.at([atom.create("report")], decode.list(decode.dynamic)),
        ),
      ),
    )
  let assert Ok(entries) = decode.run(info, decode.list(entry))
  entries
}

fn info_value(info: List(#(Atom, Dynamic)), key: String) -> Dynamic {
  let assert Ok(value) = list.key_find(info, atom.create(key))
  value
}

// A capturing handler: this module's `log/2` sends each event it is given.

@external(erlang, "persistent_term", "put")
fn put_term(key: Atom, value: Option(Subject(Dynamic))) -> Atom

@external(erlang, "persistent_term", "get")
fn get_term(
  key: Atom,
  default: Option(Subject(Dynamic)),
) -> Option(Subject(Dynamic))

@external(erlang, "logger", "add_handler")
fn add_handler(id: Atom, module: Atom, config: Dynamic) -> Dynamic

@external(erlang, "logger", "remove_handler")
fn remove_handler(id: Atom) -> Dynamic

@external(erlang, "logger", "get_handler_config")
fn get_handler_config(id: Atom) -> Result(Dynamic, Dynamic)

@external(erlang, "logger", "set_handler_config")
fn set_handler_config(id: Atom, key: Atom, value: Dynamic) -> Dynamic

@external(erlang, "logger", "get_primary_config")
fn get_primary_config() -> Dynamic

@external(erlang, "logger", "remove_primary_filter")
fn remove_primary_filter(id: Atom) -> Dynamic

fn capture_key() -> Atom {
  atom.create("fluxer_gateway_fork_redact_capture")
}

fn capture_handler() -> Atom {
  atom.create("fluxer_gateway_fork_redact_capture")
}

pub fn log(event: Dynamic, _config: Dynamic) -> Nil {
  case get_term(capture_key(), None) {
    Some(events) -> process.send(events, event)
    None -> Nil
  }
}

fn console_level() -> Option(Dynamic) {
  get_handler_config(atom.create("default"))
  |> result.replace_error(Nil)
  |> result.try(fn(config) {
    decode.run(config, decode.at([atom.create("level")], decode.dynamic))
    |> result.replace_error(Nil)
  })
  |> option.from_result
}

fn set_console_level(level: Dynamic) -> Nil {
  let _ =
    set_handler_config(atom.create("default"), atom.create("level"), level)
  Nil
}

// Runs `work` with the filter installed and every logged event captured (the
// console handler quiet meanwhile), and returns the captured events.
fn capturing(work: fn() -> Nil) -> List(Dynamic) {
  redact.install()
  let events = process.new_subject()
  put_term(capture_key(), Some(events))
  let console = console_level()
  option.map(console, fn(_) { set_console_level(a("none")) })
  let _ = remove_handler(capture_handler())
  let _ =
    add_handler(
      capture_handler(),
      atom.create("fluxer_gateway@fork@redact_test"),
      record([#("level", a("all"))]),
    )
  work()
  let _ = remove_handler(capture_handler())
  option.map(console, set_console_level)
  put_term(capture_key(), None)
  drain(events, [])
}

fn drain(events: Subject(Dynamic), acc: List(Dynamic)) -> List(Dynamic) {
  case process.receive(events, 0) {
    Ok(event) -> drain(events, [event, ..acc])
    Error(Nil) -> list.reverse(acc)
  }
}

fn labelled(events: List(Dynamic), label: #(String, String)) -> List(Dynamic) {
  let wanted = to_dynamic(#(atom.create(label.0), atom.create(label.1)))
  list.filter(events, fn(event) {
    decode.run(
      event,
      decode.at(
        [atom.create("msg")],
        decode.at([1], decode.at([atom.create("label")], decode.dynamic)),
      ),
    )
    == Ok(wanted)
  })
}

fn await_exit(pid: Pid) -> Nil {
  let monitor = process.monitor(pid)
  let assert Ok(_) =
    process.new_selector()
    |> process.select_specific_monitor(monitor, fn(down) { down })
    |> process.selector_receive(2000)
  Nil
}

// A process that holds an op 3 frame in its mailbox, an activity in its
// dictionary, and then panics with the activities as the failed value.
fn crash_holding_an_op3_frame() -> Nil {
  let pid =
    process.spawn_unlinked(fn() {
      put(atom.create("last_activity"), activity())
      put(atom.create("session_id"), dynamic.string("s1"))
      let _ =
        process.new_selector()
        |> process.select_record(atom.create("go"), 1, fn(message) { message })
        |> process.selector_receive_forever
      crash_on([activity()])
    })
  send_raw(pid, op3())
  send_raw(pid, to_dynamic(#(atom.create("frame"), frame)))
  send_raw(pid, to_dynamic(#(atom.create("go"), activity())))
  await_exit(pid)
}

fn crash_on(activities: List(Dynamic)) -> Nil {
  let assert [] = activities
  Nil
}

pub fn crash_report_loses_every_steam_app_id_test() {
  let events = capturing(crash_holding_an_op3_frame)
  let assert [report] = labelled(events, #("proc_lib", "crash"))
  assert !list.any(events, leaks)
  let info = report_info(report)
  // The process is still named, and the parts of the dump that are not an
  // app id are kept: the op 3 message keeps its shape and loses its list.
  assert info_value(info, "pid") != dynamic.nil()
  let messages = string.inspect(info_value(info, "messages"))
  assert string.contains(messages, "PresenceUpdate")
  assert string.contains(messages, "Redacted(1)")
  assert string.contains(
    string.inspect(info_value(info, "dictionary")),
    "SessionId(\"s1\")",
  )
}

pub fn the_filter_redacts_a_proc_lib_report_in_place_test() {
  let event = crash_event()
  assert leaks(event)
  let filtered = redact.filter(event, dynamic.list([]))
  assert !leaks(filtered)
  let info = report_info(filtered)
  assert info_value(info, "status") == a("running")
  assert info_value(info, "initial_call")
    == to_dynamic(#(atom.create("session"), atom.create("init"), 1))
  assert string.contains(
    string.inspect(info_value(info, "dictionary")),
    "SessionId(\"s1\")",
  )
  // A bare entry (a stack argument) keeps its name and loses its app id.
  assert string.contains(
    string.inspect(info_value(info, "error_info")),
    "\"Hades\"",
  )
}

pub fn terminate_report_loses_the_last_message_app_id_test() {
  let event =
    record([
      #("level", a("error")),
      #(
        "msg",
        to_dynamic(#(
          atom.create("report"),
          record([
            #(
              "label",
              to_dynamic(#(atom.create("gen_server"), atom.create("terminate"))),
            ),
            #("name", to_dynamic(process.self())),
            #("last_message", op3()),
            #("state", record([#("body", dynamic.string(frame))])),
            #(
              "reason",
              to_dynamic(
                #(atom.create("function_clause"), [
                  #(a("m"), a("f"), [activity()], dynamic.list([])),
                ]),
              ),
            ),
          ]),
        )),
      ),
      #("meta", record([])),
    ])
  assert leaks(event)
  let filtered = redact.filter(event, dynamic.list([]))
  assert !leaks(filtered)
  assert labelled([filtered], #("gen_server", "terminate")) == [filtered]
}

pub fn supervisor_report_loses_the_crash_value_test() {
  let subjects = process.new_subject()
  let events =
    capturing(fn() {
      let child =
        supervision.worker(fn() {
          actor.new(Nil)
          |> actor.on_message(fn(_state, activities: List(Dynamic)) {
            crash_on(activities)
            actor.continue(Nil)
          })
          |> actor.start
          |> result.map(fn(started) {
            process.send(subjects, #(started.pid, started.data))
            started
          })
        })
        |> supervision.restart(supervision.Temporary)
      let assert Ok(started) =
        supervisor.new(supervisor.OneForOne)
        |> supervisor.add(child)
        |> supervisor.start
      process.unlink(started.pid)
      let assert Ok(#(worker, subject)) = process.receive(subjects, 1000)
      // A message the actor's subject does not select: gleam_otp logs it as
      // an unexpected message, inspected whole.
      send_raw(worker, op3())
      actor.send(subject, [activity()])
      await_exit(worker)
      // The supervisor has handled the exit (and logged it) once the
      // temporary child is gone from its list.
      await_no_children(started.pid, 200)
      process.kill(started.pid)
      await_exit(started.pid)
    })
  assert labelled(events, #("supervisor", "child_terminated")) != []
  assert labelled(events, #("proc_lib", "crash")) != []
  assert list.any(events, fn(event) {
    string.contains(string.inspect(event), "unexpected message")
  })
  assert !list.any(events, leaks)
}

@external(erlang, "supervisor", "which_children")
fn which_children(supervisor: Pid) -> List(Dynamic)

fn await_no_children(supervisor: Pid, tries: Int) -> Nil {
  case which_children(supervisor), tries {
    [], _ -> Nil
    _, 0 -> panic as "the supervisor kept its crashed child"
    _, _ -> {
      process.sleep(10)
      await_no_children(supervisor, tries - 1)
    }
  }
}

pub fn a_raw_frame_binary_is_blanked_test() {
  let assert Ok(blank) =
    decode.run(redact.redact(dynamic.string(frame)), decode.string)
  assert !string.contains(blank, app_id_text)
  assert !string.contains(blank, "Hades")
  // A frame without an app id is left as it is.
  let plain = dynamic.string("{\"op\":1,\"d\":7}")
  assert redact.redact(plain) == plain
  // An inspected message (a charlist) is blanked the same way.
  assert !leaks(redact.redact(charlist(frame)))
}

@external(erlang, "unicode", "characters_to_list")
fn charlist(text: String) -> Dynamic

pub fn other_events_pass_unchanged_test() {
  let events = [
    record([
      #("level", a("info")),
      #(
        "msg",
        to_dynamic(#(atom.create("string"), "steam_app_id " <> app_id_text)),
      ),
      #("meta", record([])),
    ]),
    record([
      #("level", a("info")),
      #(
        "msg",
        to_dynamic(#(
          atom.create("report"),
          record([#("app_id", dynamic.int(app_id))]),
        )),
      ),
      #("meta", record([])),
    ]),
    record([
      #("level", a("warning")),
      #("msg", to_dynamic(#(charlist("~p"), [activity()]))),
      #("meta", record([])),
    ]),
    record([
      #("level", a("error")),
      #(
        "msg",
        to_dynamic(#(
          atom.create("report"),
          record([
            #(
              "label",
              to_dynamic(#(atom.create("proc_lib"), atom.create("crash"))),
            ),
            #("report", a("odd")),
          ]),
        )),
      ),
      #("meta", record([])),
    ]),
    record([
      #("level", a("error")),
      #(
        "msg",
        to_dynamic(#(
          atom.create("report"),
          record([
            #(
              "label",
              to_dynamic(#(atom.create("proc_lib"), atom.create("crash"))),
            ),
            #("report", dynamic.list([a("odd")])),
          ]),
        )),
      ),
      #("meta", record([])),
    ]),
  ]
  list.each(events, fn(event) {
    assert redact.filter(event, dynamic.list([])) == event
  })
}

pub fn filter_never_throws_test() {
  let odd = [
    a("not_an_event"),
    dynamic.list([]),
    record([#("msg", a("odd"))]),
    record([
      #(
        "msg",
        to_dynamic(#(
          atom.create("report"),
          record([
            #(
              "label",
              to_dynamic(#(atom.create("gen_server"), atom.create("terminate"))),
            ),
          ]),
        )),
      ),
    ]),
    record([
      #(
        "msg",
        to_dynamic(#(
          atom.create("report"),
          record([
            #(
              "label",
              to_dynamic(#(
                atom.create("supervisor"),
                atom.create("start_error"),
              )),
            ),
            #("report", improper()),
          ]),
        )),
      ),
    ]),
  ]
  list.each(odd, fn(event) {
    let _ = redact.filter(event, dynamic.list([]))
    Nil
  })
  assert redact.filter(a("not_an_event"), dynamic.list([])) == a("not_an_event")
}

// `[activity() | steam_app_id]`, an improper list.
fn improper() -> Dynamic {
  append([activity()], a("steam_app_id"))
}

@external(erlang, "lists", "append")
fn append(list: List(Dynamic), tail: Dynamic) -> Dynamic

fn primary_filters() -> List(Atom) {
  let assert Ok(filters) =
    decode.run(
      get_primary_config(),
      decode.at(
        [atom.create("filters")],
        decode.list(decode.at([0], atom.decoder())),
      ),
    )
  filters
}

pub fn install_is_idempotent_test() {
  let _ = remove_primary_filter(redact.filter_id())
  redact.install()
  redact.install()
  assert list.filter(primary_filters(), fn(id) { id == redact.filter_id() })
    == [redact.filter_id()]
  assert atom.to_string(redact.filter_id()) == "presence_crash_report_redaction"
}

pub fn installed_filter_redacts_what_handlers_receive_test() {
  let _ = remove_primary_filter(redact.filter_id())
  let events = capturing(crash_holding_an_op3_frame)
  assert labelled(events, #("proc_lib", "crash")) != []
  assert !list.any(events, leaks)
  assert list.contains(primary_filters(), redact.filter_id())
}

// sys:get_status of an actor holding an op 3 payload: the redaction keeps the
// status readable and drops the app id, and an activities list becomes its
// count.
pub fn format_status_redacts_activities_test() {
  let assert Ok(started) =
    actor.new(op3())
    |> actor.on_message(fn(state, _message: Nil) { actor.continue(state) })
    |> actor.start
  let status = get_status(started.pid)
  assert leaks(status)
  let redacted = redact.redact(status)
  assert !leaks(redacted)
  assert string.contains(string.inspect(redacted), "Redacted(1)")
  assert string.contains(string.inspect(redacted), "PresenceUpdate")
  let assert Ok(entries) =
    decode.run(
      redact.redact(
        object([#("activities", dynamic.list([activity(), activity()]))]),
      ),
      decode.at(["activities"], decode.dynamic),
    )
  assert entries == to_dynamic(#(atom.create("redacted"), 2))
}

// Gleam keeps key/value pairs as 2-tuples, not map entries: a JSON tree
// object, a pair list, a proplist. The key rule applies to them too, and the
// key itself is kept.
pub fn a_json_tree_object_loses_its_app_id_test() {
  let tree =
    json_tree.Object([
      #("name", json_tree.String("Hades")),
      #("steam_app_id", json_tree.Int(app_id)),
    ])
  assert leaks(to_dynamic(tree))
  let redacted = redact.redact(to_dynamic(tree))
  assert !leaks(redacted)
  assert redacted
    == to_dynamic(
      #(atom.create("object"), [
        #("name", to_dynamic(json_tree.String("Hades"))),
        #("steam_app_id", a("redacted")),
      ]),
    )
  // An entry still raw (a tree expanded from bytes) loses it the same way.
  let assert Ok(expanded) =
    json_tree.expand(
      json_tree.from_raw(raw_json.wrap_string(
        "{\"name\":\"Hades\",\"steam_app_id\":1145360}",
      )),
    )
  let assert json_tree.Object(_) = expanded
  assert !leaks(redact.redact(to_dynamic(expanded)))
  // An `activities` entry keeps its count.
  let input = json_tree.Object([#("activities", json_tree.Array([tree, tree]))])
  assert string.contains(
    string.inspect(redact.redact(to_dynamic(input))),
    "Redacted(2)",
  )
}

pub fn a_pair_list_loses_its_app_id_test() {
  let pairs = [#("type", 0), #("steam_app_id", app_id)]
  assert leaks(to_dynamic(pairs))
  assert redact.redact(to_dynamic(pairs))
    == to_dynamic([
      #(dynamic.string("type"), dynamic.int(0)),
      #(dynamic.string("steam_app_id"), a("redacted")),
    ])
  // A proplist with atom keys, and a charlist key.
  assert !leaks(
    redact.redact(to_dynamic([#(atom.create("steam_app_id"), app_id)])),
  )
  assert !leaks(
    redact.redact(to_dynamic([#(charlist("steam_app_id"), app_id)])),
  )
  assert redact.redact(
      to_dynamic(#(atom.create("activities"), [activity(), activity()])),
    )
    == to_dynamic(#(atom.create("activities"), #(atom.create("redacted"), 2)))
  // A pair under any other key is walked, not blanked.
  let other = to_dynamic([#("name", "Hades")])
  assert redact.redact(other) == other
}

// An iolist split between the key and its value: checked flattened, so the
// value goes with the key.
pub fn a_split_iolist_loses_its_app_id_test() {
  let tree =
    bytes_tree.from_string("{\"type\":0,\"steam_app_id\":")
    |> bytes_tree.append_string(app_id_text)
    |> bytes_tree.append_string("}")
  assert leaks(to_dynamic(tree))
  assert !leaks(redact.redact(to_dynamic(tree)))
  assert !leaks(redact.redact(to_dynamic(raw_json.from_tree(tree))))
  // The key itself split.
  let split =
    bytes_tree.from_string("{\"steam_")
    |> bytes_tree.append_string("app_id\":" <> app_id_text <> "}")
  assert !leaks(redact.redact(to_dynamic(split)))
  // A list of strings is iodata as well.
  assert !leaks(redact.redact(to_dynamic(["steam_app_id", app_id_text])))
  // Bytes without the key are left as they are.
  let plain =
    to_dynamic(
      bytes_tree.from_string("{\"op\":1,")
      |> bytes_tree.append_string("\"d\":7}"),
    )
  assert redact.redact(plain) == plain
}

// What `activities.parse_input` builds and returns for a client's op 3
// activities.
pub fn a_parsed_activity_loses_its_app_id_test() {
  let input =
    json_tree.Array([
      json_tree.Object([
        #("type", json_tree.Int(0)),
        #("name", json_tree.String("Hades")),
        #("steam_app_id", json_tree.Int(app_id)),
      ]),
    ])
  let assert Ok(parsed) = activities.parse_input(input)
  assert leaks(to_dynamic(parsed))
  assert !leaks(redact.redact(to_dynamic(parsed)))
  assert !leaks(redact.redact(to_dynamic(activities.to_bits(parsed))))
  assert !leaks(redact.redact(to_dynamic(activities.to_raw(parsed))))
  // The parser's own entry, as a stack argument would show it.
  let assert Ok(json_tree.Array([entry])) =
    json_tree.expand(json_tree.from_raw(activities.to_raw(parsed)))
  assert leaks(to_dynamic(entry))
  assert !leaks(redact.redact(to_dynamic(entry)))
  assert !leaks(redact.redact(to_dynamic(#("activities", input))))
}
