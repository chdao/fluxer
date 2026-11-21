%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(presence_activities_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

-define(STARTED_AT, 1763700000000).

%% parse_input: what an op 3 or Identify may carry

null_and_empty_clear_test() ->
    ?assertEqual({ok, []}, presence_activities:parse_input(null)),
    ?assertEqual({ok, []}, presence_activities:parse_input([])).

playing_entry_is_kept_with_known_keys_only_test() ->
    Entry = (playing(<<"Hades">>))#{<<"details">> => <<"ignored">>, <<"emoji">> => 1},
    ?assertEqual({ok, [playing(<<"Hades">>)]}, presence_activities:parse_input([Entry])).

other_types_are_dropped_test() ->
    Listening = #{<<"type">> => 2, <<"name">> => <<"Song">>, <<"started_at">> => ?STARTED_AT},
    ?assertEqual({ok, []}, presence_activities:parse_input([Listening])).

more_than_one_entry_is_invalid_test() ->
    ?assertEqual(
        invalid, presence_activities:parse_input([playing(<<"A">>), playing(<<"B">>)])
    ).

malformed_values_are_invalid_test() ->
    Bad = [
        #{},
        <<"Hades">>,
        [#{<<"name">> => <<"Hades">>, <<"started_at">> => ?STARTED_AT}],
        [#{<<"type">> => <<"0">>, <<"name">> => <<"Hades">>, <<"started_at">> => ?STARTED_AT}],
        [#{<<"type">> => 0, <<"started_at">> => ?STARTED_AT}],
        [#{<<"type">> => 0, <<"name">> => <<>>, <<"started_at">> => ?STARTED_AT}],
        [#{<<"type">> => 0, <<"name">> => 42, <<"started_at">> => ?STARTED_AT}],
        [#{<<"type">> => 0, <<"name">> => <<"Hades">>, <<"started_at">> => <<"2026-11-21">>}],
        [#{<<"type">> => 0, <<"name">> => <<"Hades">>, <<"started_at">> => 1.5}],
        [#{<<"type">> => 0, <<"name">> => <<"Hades">>, <<"started_at">> => -1}],
        [#{<<"type">> => -1, <<"name">> => <<"Hades">>, <<"started_at">> => ?STARTED_AT}],
        [<<"Hades">>]
    ],
    lists:foreach(
        fun(Value) -> ?assertEqual(invalid, presence_activities:parse_input(Value)) end, Bad
    ).

started_at_is_optional_test() ->
    Entry = #{<<"type">> => 0, <<"name">> => <<"Hades">>},
    ?assertEqual({ok, [Entry]}, presence_activities:parse_input([Entry])),
    ?assertEqual(
        {ok, [Entry]}, presence_activities:parse_input([Entry#{<<"started_at">> => null}])
    ).

name_byte_bound_test() ->
    Max = binary:copy(<<"a">>, 384),
    ?assertMatch({ok, [_]}, presence_activities:parse_input([playing(Max)])),
    ?assertEqual(
        invalid, presence_activities:parse_input([playing(<<Max/binary, "a">>)])
    ).

%% merge: per session, the most recently set activity of a visible session wins

merge_without_activities_test() ->
    ?assertEqual([], presence_activities:merge(#{})),
    ?assertEqual([], presence_activities:merge(#{<<"s1">> => session(online, [], 0)})).

merge_takes_most_recently_set_test() ->
    Sessions = #{
        <<"s1">> => session(online, [playing(<<"Old">>)], 1),
        <<"s2">> => session(idle, [playing(<<"New">>)], 2),
        <<"s3">> => session(dnd, [], 3)
    },
    ?assertEqual([playing(<<"New">>)], presence_activities:merge(Sessions)).

merge_ignores_invisible_and_offline_sessions_test() ->
    Sessions = #{
        <<"s1">> => session(online, [playing(<<"Shown">>)], 1),
        <<"s2">> => session(invisible, [playing(<<"Hidden">>)], 2),
        <<"s3">> => session(offline, [playing(<<"Resuming">>)], 3)
    },
    ?assertEqual([playing(<<"Shown">>)], presence_activities:merge(Sessions)).

merge_of_only_invisible_sessions_is_empty_test() ->
    Sessions = #{<<"s1">> => session(invisible, [playing(<<"Hidden">>)], 1)},
    ?assertEqual([], presence_activities:merge(Sessions)).

%% presence_payload: always present, empty when not visible

payload_carries_activities_test() ->
    Payload = presence_payload:build(user(false), online, false, false, null, [playing(<<"Hades">>)]),
    ?assertEqual([playing(<<"Hades">>)], maps:get(<<"activities">>, Payload)).

payload_hides_activities_when_offline_or_invisible_test() ->
    lists:foreach(
        fun(Status) ->
            Payload = presence_payload:build(
                user(false), Status, false, false, null, [playing(<<"Hades">>)]
            ),
            ?assertEqual([], maps:get(<<"activities">>, Payload))
        end,
        [offline, invisible, <<"invisible">>, <<"offline">>]
    ).

payload_hides_activities_of_profile_restricted_users_test() ->
    Payload = presence_payload:build(user(true), online, false, false, null, [playing(<<"Hades">>)]),
    ?assertEqual([], maps:get(<<"activities">>, Payload)).

payload_without_activities_has_empty_list_test() ->
    Payload = presence_payload:build(user(false), idle, false, false, null, null),
    ?assertEqual([], maps:get(<<"activities">>, Payload)).

payload_from_unknown_shape_is_empty_test() ->
    Payload = presence_payload:build(user(false), online, false, false, null, <<"junk">>),
    ?assertEqual([], maps:get(<<"activities">>, Payload)).

%% op 3 parsing in the gateway handler

op3_keeps_valid_activities_test() ->
    {ok, Data} = gateway_handler_dispatch:validate_presence_data(#{
        <<"status">> => <<"online">>, <<"activities">> => [playing(<<"Hades">>)]
    }),
    ?assertEqual([playing(<<"Hades">>)], maps:get(<<"activities">>, Data)).

op3_without_activities_has_no_key_test() ->
    {ok, Data} = gateway_handler_dispatch:validate_presence_data(#{<<"status">> => <<"idle">>}),
    ?assertNot(maps:is_key(<<"activities">>, Data)).

op3_null_activities_clear_test() ->
    {ok, Data} = gateway_handler_dispatch:validate_presence_data(#{
        <<"status">> => <<"online">>, <<"activities">> => null
    }),
    ?assertEqual([], maps:get(<<"activities">>, Data)).

op3_invalid_activities_clear_only_that_field_test() ->
    {ok, Data} = gateway_handler_dispatch:validate_presence_data(#{
        <<"status">> => <<"dnd">>,
        <<"afk">> => true,
        <<"activities">> => <<"Hades">>,
        <<"custom_status">> => null
    }),
    ?assertEqual([], maps:get(<<"activities">>, Data)),
    ?assertEqual(dnd, maps:get(status, Data)),
    ?assertEqual(true, maps:get(afk, Data)),
    ?assertEqual(null, maps:get(<<"custom_status">>, Data)).

%% presence process: clearing and unchanged input need no RPC

clear_sets_session_activities_test() ->
    State = state(#{<<"s1">> => (session(online, [playing(<<"Hades">>)], 1))#{
        activities_input => [playing(<<"Hades">>)]
    }}),
    NewState = presence_update:maybe_handle_activities(
        #{session_id => <<"s1">>, <<"activities">> => []}, State
    ),
    Session = maps:get(<<"s1">>, maps:get(sessions, NewState)),
    ?assertEqual([], maps:get(activities, Session)),
    ?assertEqual([], presence_activities:merge(maps:get(sessions, NewState))).

unchanged_input_is_a_no_op_test() ->
    Input = [playing(<<"Hades">>)],
    State = state(#{<<"s1">> => (session(online, Input, 1))#{activities_input => Input}}),
    ?assertEqual(
        State,
        presence_update:maybe_handle_activities(
            #{session_id => <<"s1">>, <<"activities">> => Input}, State
        )
    ).

update_without_activities_key_keeps_them_test() ->
    State = state(#{<<"s1">> => session(online, [playing(<<"Hades">>)], 1)}),
    ?assertEqual(
        State,
        presence_update:maybe_handle_activities(#{session_id => <<"s1">>, status => idle}, State)
    ).

unknown_session_is_ignored_test() ->
    State = state(#{}),
    ?assertEqual(
        State,
        presence_update:maybe_handle_activities(
            #{session_id => <<"gone">>, <<"activities">> => []}, State
        )
    ).

%% RPC request and response

rpc_request_shape_test() ->
    Request = presence_activities_validation:build_request(42, [playing(<<"Hades">>)]),
    ?assertEqual(<<"validate_activities">>, maps:get(<<"type">>, Request)),
    ?assertEqual(<<"42">>, maps:get(<<"user_id">>, Request)),
    ?assertEqual([playing(<<"Hades">>)], maps:get(<<"activities">>, Request)).

rpc_response_parsing_test() ->
    ?assertEqual(
        {ok, [playing(<<"Hades">>)]},
        presence_activities_validation:parse_response(#{
            <<"activities">> => [playing(<<"Hades">>)]
        })
    ),
    ?assertEqual(
        {ok, []}, presence_activities_validation:parse_response(#{<<"activities">> => []})
    ),
    ?assertEqual(
        {error, invalid_response}, presence_activities_validation:parse_response(#{})
    ).

empty_list_needs_no_rpc_test() ->
    ?assertEqual({ok, []}, presence_activities_validation:validate(42, [])).

%% member lists resync when only the activity changes

member_list_resyncs_on_activity_change_test() ->
    Old = presence_payload:build(user(false), online, false, false, null, []),
    New = presence_payload:build(user(false), online, false, false, null, [playing(<<"Hades">>)]),
    ?assert(guild_member_list_write:presence_change_resyncs_lists(Old, New)),
    ?assertNot(guild_member_list_write:presence_change_resyncs_lists(New, New)).

playing(Name) ->
    #{<<"type">> => 0, <<"name">> => Name, <<"started_at">> => ?STARTED_AT}.

session(Status, Activities, Seq) ->
    #{status => Status, afk => false, mobile => false, activities => Activities, activities_seq => Seq}.

state(Sessions) ->
    #{user_id => 42, sessions => Sessions}.

user(ProfileRestricted) ->
    #{
        <<"id">> => <<"42">>,
        <<"username">> => <<"someone">>,
        <<"discriminator">> => <<"0001">>,
        <<"avatar">> => null,
        <<"flags">> => 0,
        <<"profile_restricted">> => ProfileRestricted
    }.

-endif.
