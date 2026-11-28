%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(presence_crash_report_filter_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

%% Crash reports name the process (and so, for a session or presence, the user): the
%% primary logger filter must take every Steam app id out of them before any handler
%% formats one.

-define(APP_ID, 1145360).

activity() ->
    #{<<"type">> => 0, <<"name">> => <<"Hades">>, <<"steam_app_id">> => ?APP_ID}.

crash_event() ->
    Info = [
        {initial_call, {session, init, ['Argument__1']}},
        {pid, self()},
        {registered_name, []},
        {error_info,
            {error, function_clause, [
                {presence_activities, parse_playing, [activity(), input], [{line, 1}]},
                {session, handle_cast, 2, [{file, "session.erl"}, {line, 2}]}
            ]}},
        {ancestors, [self()]},
        {message_queue_len, 1},
        {messages, [{session_activities, <<"s1">>, [activity()]}, {'$gen_cast', activity()}]},
        {links, []},
        {dictionary, [{last_activity, activity()}, {user_id, 42}]},
        {trap_exit, false},
        {status, running},
        {heap_size, 1},
        {stack_size, 1},
        {reductions, 1}
    ],
    #{
        level => error,
        msg => {report, #{label => {proc_lib, crash}, report => [Info, []]}},
        meta => #{pid => self(), time => 1}
    }.

contains_app_id(Term) ->
    contains_integer(Term).

contains_integer(?APP_ID) -> true;
contains_integer(Map) when is_map(Map) ->
    contains_integer(maps:to_list(Map));
contains_integer([H | T]) ->
    contains_integer(H) orelse contains_integer(T);
contains_integer(Tuple) when is_tuple(Tuple) -> contains_integer(tuple_to_list(Tuple));
contains_integer(_) -> false.

crash_report_loses_every_steam_app_id_test() ->
    Event = crash_event(),
    ?assert(contains_app_id(Event)),
    Filtered = presence_crash_report_filter:filter(Event, []),
    ?assertMatch(#{msg := {report, #{label := {proc_lib, crash}}}}, Filtered),
    ?assertNot(contains_app_id(Filtered)),
    #{msg := {report, #{report := [Info, []]}}} = Filtered,
    %% The rest of the report is untouched, the user id in the dictionary included.
    ?assertEqual(running, proplists:get_value(status, Info)),
    ?assertEqual({session, init, ['Argument__1']}, proplists:get_value(initial_call, Info)),
    ?assertEqual(42, proplists:get_value(user_id, proplists:get_value(dictionary, Info))),
    ?assertEqual(
        [{session_activities, <<"s1">>, {redacted, 1}}, {'$gen_cast', redacted_activity()}],
        proplists:get_value(messages, Info)
    ),
    ?assertMatch({error, function_clause, [_, _]}, proplists:get_value(error_info, Info)).

redacted_activity() ->
    #{<<"type">> => 0, <<"name">> => <<"Hades">>, <<"steam_app_id">> => redacted}.

gen_server_terminate_report_loses_the_last_message_app_id_test() ->
    Event = #{
        level => error,
        msg =>
            {report, #{
                label => {gen_server, terminate},
                name => self(),
                last_message => {session_activities, <<"s1">>, [activity()]},
                state => #{},
                reason => {function_clause, [{m, f, [activity()], []}]}
            }},
        meta => #{}
    },
    Filtered = presence_crash_report_filter:filter(Event, []),
    ?assertNot(contains_app_id(Filtered)),
    ?assertMatch(#{msg := {report, #{label := {gen_server, terminate}}}}, Filtered).

other_events_pass_unchanged_test() ->
    Events = [
        #{level => info, msg => {string, "steam_app_id 1145360"}, meta => #{}},
        #{level => info, msg => {report, #{app_id => ?APP_ID}}, meta => #{}},
        #{level => warning, msg => {"~p", [activity()]}, meta => #{}},
        #{level => error, msg => {report, #{label => {proc_lib, crash}, report => odd}}, meta => #{}},
        #{level => error, msg => {report, #{label => {proc_lib, crash}, report => [odd]}}, meta => #{}}
    ],
    [?assertEqual(Event, presence_crash_report_filter:filter(Event, [])) || Event <- Events].

filter_never_throws_test() ->
    ?assertEqual(not_an_event, presence_crash_report_filter:filter(not_an_event, [])).

install_is_idempotent_test() ->
    _ = logger:remove_primary_filter(presence_crash_report_filter:filter_id()),
    try
        ?assertEqual(ok, presence_crash_report_filter:install()),
        ?assertEqual(ok, presence_crash_report_filter:install()),
        #{filters := Filters} = logger:get_primary_config(),
        ?assertMatch(
            [_], [F || {Id, _} = F <- Filters, Id =:= presence_crash_report_filter:filter_id()]
        )
    after
        _ = logger:remove_primary_filter(presence_crash_report_filter:filter_id())
    end.

installed_filter_redacts_what_handlers_receive_test() ->
    _ = logger:remove_primary_filter(presence_crash_report_filter:filter_id()),
    ok = presence_crash_report_filter:install(),
    #{filters := Filters} = logger:get_primary_config(),
    {_, {Fun, Arg}} = lists:keyfind(presence_crash_report_filter:filter_id(), 1, Filters),
    try
        ?assertNot(contains_app_id(Fun(crash_event(), Arg)))
    after
        _ = logger:remove_primary_filter(presence_crash_report_filter:filter_id())
    end.

-endif.
