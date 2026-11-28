%% SPDX-License-Identifier: AGPL-3.0-or-later

%% A primary logger filter that keeps Steam app ids out of crash reports.
%%
%% `format_status/1` redacts a presence or session process's state, but a proc_lib crash
%% report also prints the process's queued messages (a `{session_activities, ...}` cast),
%% its error_info (a `function_clause` stack whose arguments are activity maps) and its
%% process dictionary, next to a pid and initial call that name the user. This filter runs
%% `presence_activities:redact/1` over those three parts of every proc_lib crash report,
%% and over the last message and reason of a gen_server terminate report, before any
%% handler formats them. Everything else passes unchanged.
%%
%% A logger filter that throws is removed by logger, so the filter never throws: an event
%% it cannot read passes as it is.

-module(presence_crash_report_filter).
-typing([eqwalizer]).

-export([install/0, filter/2, filter_id/0]).

-define(FILTER_ID, presence_crash_report_redaction).
-define(PROC_LIB_KEYS, [messages, error_info, dictionary]).
-define(GEN_SERVER_KEYS, [last_message, reason]).

-spec filter_id() -> atom().
filter_id() -> ?FILTER_ID.

%% Adds the filter once; installing again (an application restart) is a no-op.
-spec install() -> ok.
install() ->
    case logger:add_primary_filter(?FILTER_ID, {fun ?MODULE:filter/2, []}) of
        ok -> ok;
        {error, {already_exist, _}} -> ok
    end.

-spec filter(term(), term()) -> term().
filter(Event, _Arg) ->
    try
        redact_event(Event)
    catch
        _:_ -> Event
    end.

-spec redact_event(term()) -> term().
redact_event(
    #{msg := {report, #{label := {proc_lib, crash}, report := [Info | Rest]} = Report}} = Event
) when is_list(Info) ->
    Event#{msg => {report, Report#{report => [redact_proplist(Info) | Rest]}}};
redact_event(#{msg := {report, #{label := {gen_server, terminate}} = Report}} = Event) ->
    Event#{msg => {report, redact_keys(Report, ?GEN_SERVER_KEYS)}};
redact_event(Event) ->
    Event.

-spec redact_proplist(list()) -> list().
redact_proplist(Info) ->
    [redact_entry(Entry) || Entry <- Info].

-spec redact_entry(term()) -> term().
redact_entry({Key, Value}) when is_atom(Key) ->
    case lists:member(Key, ?PROC_LIB_KEYS) of
        true -> {Key, presence_activities:redact(Value)};
        false -> {Key, Value}
    end;
redact_entry(Other) ->
    Other.

-spec redact_keys(map(), [atom()]) -> map().
redact_keys(Report, Keys) ->
    maps:map(
        fun(Key, Value) ->
            case lists:member(Key, Keys) of
                true -> presence_activities:redact(Value);
                false -> Value
            end
        end,
        Report
    ).
