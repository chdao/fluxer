%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(presence_activities_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

-define(STARTED_AT, 1763700000000).
-define(HASH, <<"3f9c0a7d12e4b8a6">>).
-define(COVER, <<"5e1fa0c2b3d4e5f6">>).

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

%% steam_app_id: kept on client input when valid, otherwise only the key is dropped

parse_input_keeps_valid_steam_app_id_test() ->
    lists:foreach(
        fun(AppId) ->
            Entry = (playing(<<"Hades">>))#{<<"steam_app_id">> => AppId},
            ?assertEqual({ok, [Entry]}, presence_activities:parse_input([Entry]))
        end,
        [1, 1145360, 4294967295]
    ).

bad_steam_app_id_drops_only_the_key_test() ->
    lists:foreach(
        fun(Bad) ->
            Entry = (playing(<<"Hades">>))#{<<"steam_app_id">> => Bad},
            ?assertEqual({ok, [playing(<<"Hades">>)]}, presence_activities:parse_input([Entry]))
        end,
        [0, -1, 4294967296, <<"1145360">>, 1.5, null]
    ).

client_icon_is_always_dropped_test() ->
    Entry = (playing(<<"Hades">>))#{<<"icon">> => icon(?HASH)},
    ?assertEqual({ok, [playing(<<"Hades">>)]}, presence_activities:parse_input([Entry])),
    WithAppId = Entry#{<<"steam_app_id">> => 1145360},
    ?assertEqual(
        {ok, [(playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360}]},
        presence_activities:parse_input([WithAppId])
    ).

%% parse_validated: the API's answer and what goes into a presence object

parse_validated_keeps_well_formed_icon_test() ->
    Entry = (playing(<<"Hades">>))#{<<"icon">> => icon(?HASH)},
    ?assertEqual({ok, [Entry]}, presence_activities:parse_validated([Entry])),
    ?assertEqual({ok, []}, presence_activities:parse_validated([])),
    ?assertEqual({ok, []}, presence_activities:parse_validated(null)).

parse_validated_drops_bad_icon_only_test() ->
    Bad = [
        #{<<"source">> => <<"epic">>, <<"hash">> => ?HASH},
        #{<<"source">> => <<"Steam">>, <<"hash">> => ?HASH},
        icon(binary:part(?HASH, 0, 15)),
        icon(<<?HASH/binary, "0">>),
        icon(<<"3F9C0A7D12E4B8A6">>),
        icon(<<"3f9c0a7d12e4b8ag">>),
        icon(binary_to_list(?HASH)),
        #{<<"source">> => <<"steam">>},
        #{<<"hash">> => ?HASH},
        (icon(?HASH))#{<<"url">> => <<"https://example.invalid/x.png">>},
        <<"steam">>,
        [icon(?HASH)],
        null
    ],
    lists:foreach(
        fun(Icon) ->
            Entry = (playing(<<"Hades">>))#{<<"icon">> => Icon},
            ?assertEqual(
                {ok, [playing(<<"Hades">>)]}, presence_activities:parse_validated([Entry])
            )
        end,
        Bad
    ).

parse_validated_keeps_a_well_formed_cover_test() ->
    Icon = (icon(?HASH))#{<<"cover">> => ?COVER},
    Entry = (playing(<<"Hades">>))#{<<"icon">> => Icon},
    ?assertEqual({ok, [Entry]}, presence_activities:parse_validated([Entry])),
    %% A presence object is read with the same parser, so the cover reaches viewers.
    ?assertEqual(
        [Entry],
        presence_activities:visible(<<"online">>, false, [Entry])
    ).

parse_validated_drops_a_bad_cover_and_keeps_the_icon_test() ->
    Bad = [
        binary:part(?COVER, 0, 15),
        <<?COVER/binary, "0">>,
        <<"5E1FA0C2B3D4E5F6">>,
        <<"5e1fa0c2b3d4e5fg">>,
        <<"https://example.invalid/x.png">>,
        <<>>,
        binary_to_list(?COVER),
        42,
        null,
        #{<<"hash">> => ?COVER}
    ],
    lists:foreach(
        fun(Cover) ->
            Entry = (playing(<<"Hades">>))#{<<"icon">> => (icon(?HASH))#{<<"cover">> => Cover}},
            ?assertEqual(
                {ok, [(playing(<<"Hades">>))#{<<"icon">> => icon(?HASH)}]},
                presence_activities:parse_validated([Entry])
            )
        end,
        Bad
    ).

parse_validated_never_keeps_a_cover_without_a_valid_icon_test() ->
    Entry = (playing(<<"Hades">>))#{
        <<"icon">> => #{<<"source">> => <<"steam">>, <<"hash">> => <<"bad">>, <<"cover">> => ?COVER}
    },
    ?assertEqual({ok, [playing(<<"Hades">>)]}, presence_activities:parse_validated([Entry])),
    %% A client cannot send a cover either.
    Input = (playing(<<"Hades">>))#{<<"icon">> => (icon(?HASH))#{<<"cover">> => ?COVER}},
    ?assertEqual({ok, [playing(<<"Hades">>)]}, presence_activities:parse_input([Input])).

parse_validated_refuses_what_parse_input_refuses_test() ->
    ?assertEqual(invalid, presence_activities:parse_validated(<<"Hades">>)),
    ?assertEqual(
        invalid, presence_activities:parse_validated([playing(<<"A">>), playing(<<"B">>)])
    ),
    ?assertEqual(
        invalid,
        presence_activities:parse_validated([#{<<"type">> => 0, <<"name">> => <<>>}])
    ).

presence_object_never_carries_steam_app_id_test() ->
    Both = (playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360, <<"icon">> => icon(?HASH)},
    Shown = (playing(<<"Hades">>))#{<<"icon">> => icon(?HASH)},
    ?assertEqual({ok, [Shown]}, presence_activities:parse_validated([Both])),
    ?assertEqual([Shown], presence_activities:visible(<<"online">>, false, [Both])),
    Sessions = #{<<"s1">> => session(online, [Both], 1)},
    Payload = presence_payload:build(
        user(false), online, false, false, null, presence_activities:merge(Sessions)
    ),
    ?assertEqual([Shown], maps:get(<<"activities">>, Payload)),
    [Activity] = maps:get(<<"activities">>, Payload),
    ?assertNot(maps:is_key(<<"steam_app_id">>, Activity)).

visible_still_hides_everything_test() ->
    Shown = [(playing(<<"Hades">>))#{<<"icon">> => icon(?HASH)}],
    ?assertEqual([], presence_activities:visible(<<"offline">>, false, Shown)),
    ?assertEqual([], presence_activities:visible(<<"invisible">>, false, Shown)),
    ?assertEqual([], presence_activities:visible(<<"online">>, true, Shown)),
    Restricted = presence_payload:build(user(true), online, false, false, null, Shown),
    ?assertEqual([], maps:get(<<"activities">>, Restricted)).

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

op3_drops_client_icon_keeps_app_id_test() ->
    {ok, Data} = gateway_handler_dispatch:validate_presence_data(#{
        <<"status">> => <<"online">>,
        <<"activities">> => [
            (playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360, <<"icon">> => icon(?HASH)}
        ]
    }),
    ?assertEqual(
        [(playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360}],
        maps:get(<<"activities">>, Data)
    ).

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

changed_app_id_is_a_changed_input_test() ->
    {ok, Hades} = presence_activities:parse_input([
        (playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360}
    ]),
    {ok, Other} = presence_activities:parse_input([
        (playing(<<"Hades">>))#{<<"steam_app_id">> => 1145361}
    ]),
    ?assertNot(Hades =:= Other),
    {ok, NoAppId} = presence_activities:parse_input([playing(<<"Hades">>)]),
    ?assertNot(Hades =:= NoAppId),
    State = state(#{<<"s1">> => (session(online, [], 1))#{activities_input => Hades}}),
    ?assertEqual(
        State,
        presence_update:maybe_handle_activities(
            #{session_id => <<"s1">>, <<"activities">> => Hades}, State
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

%% presence process: what reaches the validation (the RPC), with the fun passed in

changed_app_id_reaches_validation_test() ->
    Old = [(playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360}],
    New = [(playing(<<"Hades">>))#{<<"steam_app_id">> => 1145361}],
    Answer = [(playing(<<"Hades">>))#{<<"icon">> => icon(?HASH)}],
    State = (state(#{<<"s1">> => (session(online, [playing(<<"Hades">>)], 1))#{
        activities_input => Old
    }}))#{activities_seq => 1},
    NewState = presence_update:maybe_handle_activities(
        #{session_id => <<"s1">>, <<"activities">> => New}, State, recording({ok, Answer})
    ),
    ?assertEqual([{validate, 42, New}], drain_validations()),
    Session = maps:get(<<"s1">>, maps:get(sessions, NewState)),
    ?assertEqual(Answer, maps:get(activities, Session)),
    ?assertEqual(New, maps:get(activities_input, Session)),
    ?assertEqual(2, maps:get(activities_seq, Session)),
    ?assertEqual(2, maps:get(activities_seq, NewState)).

identical_input_calls_no_validation_test() ->
    Input = [(playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360}],
    State = state(#{<<"s1">> => (session(online, [playing(<<"Hades">>)], 1))#{
        activities_input => Input
    }}),
    ?assertEqual(
        State,
        presence_update:maybe_handle_activities(
            #{session_id => <<"s1">>, <<"activities">> => Input}, State, recording({ok, []})
        )
    ),
    ?assertEqual([], drain_validations()).

validation_error_stores_no_activities_test() ->
    Input = [(playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360}],
    State = state(#{<<"s1">> => session(online, [playing(<<"Hades">>)], 1)}),
    NewState = presence_update:maybe_handle_activities(
        #{session_id => <<"s1">>, <<"activities">> => Input}, State, recording({error, timeout})
    ),
    ?assertEqual([{validate, 42, Input}], drain_validations()),
    Session = maps:get(<<"s1">>, maps:get(sessions, NewState)),
    ?assertEqual([], maps:get(activities, Session)),
    ?assertEqual(Input, maps:get(activities_input, Session)).

%% format_status: crash reports and sys:get_status never pair the user with an app id

format_status_redacts_activities_test() ->
    Input = [(playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360}],
    Shown = [(playing(<<"Hades">>))#{<<"icon">> => icon(?HASH)}],
    PresenceState = (state(#{<<"s1">> => (session(online, Shown, 1))#{
        activities_input => Input
    }}))#{activities_seq => 1},
    SessionState = #{id => <<"s1">>, user_id => 42, activities => Input},
    Message = {'$gen_cast', {session_activities, <<"s1">>, Input}},
    Op3 = {presence_update, #{<<"status">> => <<"online">>, <<"activities">> => Input}},
    Reason = {function_clause, [{m, f, [hd(Input)], []}]},
    lists:foreach(
        fun(Module) ->
            Status = Module:format_status(#{
                state => PresenceState,
                message => Message,
                log => [{in, Op3}],
                reason => Reason
            }),
            Text = lists:flatten(io_lib:format("~p", [Status])),
            ?assertEqual(nomatch, string:find(Text, "1145360")),
            ?assertNotEqual(nomatch, string:find(Text, "42")),
            %% Whole activity lists are left out; a bare entry (the crash reason) only
            %% loses its app id.
            Lists = lists:flatten(io_lib:format("~p", [maps:without([reason], Status)])),
            ?assertEqual(nomatch, string:find(Lists, "Hades")),
            SessionText = lists:flatten(
                io_lib:format("~p", [Module:format_status(#{state => SessionState})])
            ),
            ?assertEqual(nomatch, string:find(SessionText, "1145360"))
        end,
        [presence, session]
    ),
    #{state := #{sessions := #{<<"s1">> := Redacted}}} =
        presence:format_status(#{state => PresenceState}),
    ?assertEqual({redacted, 1}, maps:get(activities, Redacted)),
    ?assertEqual({redacted, 1}, maps:get(activities_input, Redacted)).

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

rpc_response_keeps_icon_and_drops_steam_app_id_test() ->
    Answer = (playing(<<"Hades">>))#{<<"steam_app_id">> => 1145360, <<"icon">> => icon(?HASH)},
    ?assertEqual(
        {ok, [(playing(<<"Hades">>))#{<<"icon">> => icon(?HASH)}]},
        presence_activities_validation:parse_response(#{<<"activities">> => [Answer]})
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

recording(Answer) ->
    Self = self(),
    fun(UserId, Activities) ->
        Self ! {validate, UserId, Activities},
        Answer
    end.

drain_validations() ->
    receive
        {validate, _, _} = Call -> [Call | drain_validations()]
    after 0 -> []
    end.

icon(Hash) ->
    #{<<"source">> => <<"steam">>, <<"hash">> => Hash}.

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
