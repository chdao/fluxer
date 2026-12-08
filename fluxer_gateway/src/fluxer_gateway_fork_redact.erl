%% SPDX-License-Identifier: AGPL-3.0-or-later

%% The fork's primary logger filter: keeps Steam app ids out of crash reports
%% (spec 4.7). A crash report names the process, and for a session, a socket or
%% a presence process that names the user; the op 3 frame still in its mailbox,
%% a panic's value or a stack's arguments would pair the user with the game.
%%
%% The filter walks only the report kinds that dump a process's data:
%%   - proc_lib crash reports (every Gleam actor and process.spawn): the
%%     messages, error_info and dictionary entries;
%%   - gen_server, gen_statem and gen_event terminate reports (httpc's handler
%%     holds an API request body): every value;
%%   - supervisor child_terminated, start_error and shutdown_error reports (the
%%     exit reason of a crashed actor carries a panic's value): every entry;
%%   - the emulator's "Error in process" report for a process started without
%%     proc_lib: its arguments;
%%   - gleam_otp's "Actor discarding unexpected message: ~s" warning, which
%%     prints the whole message: its argument.
%%
%% Inside those, a key `activities` / `activities_input` has its value
%% replaced by `{redacted, Count}` (or `redacted`) and a key `steam_app_id` has
%% its value replaced by `redacted`. A key is an atom, a binary or a charlist,
%% and is one either of a map or of a 2-tuple `{Key, Value}`: Gleam keeps
%% key/value pairs as 2-tuples (`List(#(String, a))`, a proplist, a
%% `json_tree.Object` entry, which the fork's activities parser builds). Any
%% binary, and any iodata or chardata list (an iolist, a `BytesTree` or
%% `RawJson`, a charlist), whose bytes contain `steam_app_id` is replaced whole
%% (a raw frame, a canonical JSON value, an inspected message); a list is
%% checked flattened, so an iolist split between the key and its value loses
%% both. Everything else passes unchanged.
%%
%% What this cannot see: an app id held with no key and no text around it (a
%% bare integer, a record field). The fork keeps app ids only in JSON bytes and
%% JSON trees, which are covered.
%%
%% Logger removes a filter that throws, so the filter never throws: an event it
%% cannot read passes as it is.

-module(fluxer_gateway_fork_redact).

-export([install/0, filter/2, filter_id/0, redact/1]).

-define(FILTER_ID, presence_crash_report_redaction).
-define(PROC_LIB_KEYS, [messages, error_info, dictionary]).
-define(NEEDLE, <<"steam_app_id">>).
-define(BLANK, <<"[redacted]">>).
-define(UNEXPECTED_MESSAGE, "Actor discarding unexpected message: ~s").

filter_id() -> ?FILTER_ID.

%% Adds the filter once; installing again (an application restart) is a no-op.
install() ->
    case logger:add_primary_filter(?FILTER_ID, {fun ?MODULE:filter/2, []}) of
        ok -> nil;
        {error, {already_exist, _}} -> nil
    end.

filter(Event, _Arg) ->
    try
        redact_event(Event)
    catch
        _:_ -> Event
    end.

redact_event(
    #{msg := {report, #{label := {proc_lib, crash}, report := [Info | Rest]} = Report}} = Event
) when is_list(Info) ->
    Event#{msg => {report, Report#{report => [redact_proplist(Info) | Rest]}}};
redact_event(#{msg := {report, #{label := {Behaviour, terminate}} = Report}} = Event) when
    Behaviour =:= gen_server; Behaviour =:= gen_statem; Behaviour =:= gen_event
->
    Event#{msg => {report, redact(Report)}};
redact_event(#{msg := {report, #{label := {supervisor, Context}, report := Entries} = Report}} = Event) when
    (Context =:= child_terminated orelse Context =:= start_error orelse
        Context =:= shutdown_error),
    is_list(Entries)
->
    Event#{msg => {report, Report#{report => redact_list(Entries)}}};
redact_event(
    #{msg := {Format, Args}, meta := #{error_logger := #{emulator := true}}} = Event
) when is_list(Args) ->
    Event#{msg => {Format, redact_list(Args)}};
redact_event(#{msg := {?UNEXPECTED_MESSAGE, Args}} = Event) when is_list(Args) ->
    Event#{msg => {?UNEXPECTED_MESSAGE, redact_list(Args)}};
redact_event(Event) ->
    Event.

redact_proplist(Info) ->
    [redact_entry(Entry) || Entry <- Info].

redact_entry({Key, Value}) when is_atom(Key) ->
    case lists:member(Key, ?PROC_LIB_KEYS) of
        true -> {Key, redact(Value)};
        false -> {Key, Value}
    end;
redact_entry(Other) ->
    Other.

%% The redaction for any term.
redact(Binary) when is_binary(Binary) ->
    case binary:match(Binary, ?NEEDLE) of
        nomatch -> Binary;
        _ -> ?BLANK
    end;
redact(Map) when is_map(Map) ->
    maps:map(fun redact_pair/2, Map);
redact(List) when is_list(List) ->
    case text(List) of
        {ok, Text} ->
            %% Only bytes or characters: nothing but the text to redact.
            case binary:match(Text, ?NEEDLE) of
                nomatch -> List;
                _ -> ?BLANK
            end;
        error ->
            redact_list(List)
    end;
redact({Key, Value}) ->
    case key_kind(Key) of
        other -> {redact(Key), redact(Value)};
        _ -> {Key, redact_pair(Key, Value)}
    end;
redact(Tuple) when is_tuple(Tuple) ->
    list_to_tuple(redact_list(tuple_to_list(Tuple)));
redact(Other) ->
    Other.

%% Element by element, proper and improper lists alike (a format's arguments
%% stay a list).
redact_list([Head | Tail]) ->
    [redact(Head) | redact_list(Tail)];
redact_list([]) ->
    [];
redact_list(Tail) ->
    redact(Tail).

redact_pair(Key, Value) ->
    case key_kind(Key) of
        activities -> redacted_list(Value);
        app_id -> redacted;
        other -> redact(Value)
    end.

key_kind(Key) when
    Key =:= activities;
    Key =:= activities_input;
    Key =:= <<"activities">>;
    Key =:= <<"activities_input">>;
    Key =:= "activities";
    Key =:= "activities_input"
->
    activities;
key_kind(Key) when Key =:= steam_app_id; Key =:= ?NEEDLE; Key =:= "steam_app_id" ->
    app_id;
key_kind(_) ->
    other.

%% A list keeps its count; a JSON tree array (`{array, Items}`) too.
redacted_list({array, Items}) ->
    redacted_list(Items);
redacted_list(List) when is_list(List) ->
    try length(List) of
        Count -> {redacted, Count}
    catch
        _:_ -> redacted
    end;
redacted_list(_) ->
    redacted.

%% The flattened text of a list made only of bytes and binaries (iodata: an
%% iolist, a `BytesTree`) or of characters and binaries (chardata: a printable
%% charlist), or `error` for any other list.
text(List) ->
    try
        {ok, iolist_to_binary(List)}
    catch
        _:_ -> chardata(List)
    end.

chardata(List) ->
    try unicode:characters_to_binary(List) of
        Text when is_binary(Text) -> {ok, Text};
        _ -> error
    catch
        _:_ -> error
    end.
