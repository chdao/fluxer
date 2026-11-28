%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(member_cosmetics_features_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

-define(GUILD_ID, 1564399299419176960).
-define(USER_ID, 1564399299419176961).

%% READY advertises the capability, after presence_activities (game_icons follows it).

ready_gateway_features_lists_member_cosmetics_test() ->
    ?assertEqual(
        [<<"presence_activities">>, <<"member_cosmetics">>, <<"game_icons">>],
        session_ready_dispatch:gateway_features()
    ).

%% The API turns member_cosmetics off for the instance when the limits disable it for everyone:
%% READY then leaves it out, and the session data key never reaches the client.

ready_leaves_out_features_the_api_disables_test() ->
    ?assertEqual(
        [<<"presence_activities">>, <<"game_icons">>],
        session_ready_dispatch:gateway_features(
            #{<<"disabled_gateway_features">> => [<<"member_cosmetics">>]}
        )
    ),
    ?assertEqual(
        [<<"presence_activities">>, <<"member_cosmetics">>, <<"game_icons">>],
        session_ready_dispatch:gateway_features(#{})
    ),
    ?assertEqual(
        [<<"presence_activities">>, <<"member_cosmetics">>, <<"game_icons">>],
        session_ready_dispatch:gateway_features(#{<<"disabled_gateway_features">> => null})
    ).

final_ready_drops_the_disabled_features_key_test() ->
    State = #{
        id => <<"session">>,
        version => 1,
        bot => false,
        guilds => #{},
        collected_guild_states => [],
        collected_sessions => [],
        ready => #{<<"disabled_gateway_features">> => [<<"member_cosmetics">>]}
    },
    Ready = session_ready_dispatch:build_final_ready_data(State, [], []),
    ?assertNot(maps:is_key(<<"disabled_gateway_features">>, Ready)),
    ?assertEqual(
        [<<"presence_activities">>, <<"game_icons">>], maps:get(<<"gateway_features">>, Ready)
    ).

%% The API publishes GUILD_NAMEPLATES_UPDATE by name; the gateway knows the atom.

guild_nameplates_update_atom_round_trips_test() ->
    ?assertEqual(
        guild_nameplates_update, event_atoms:normalize(<<"GUILD_NAMEPLATES_UPDATE">>)
    ),
    ?assertEqual(
        guild_nameplates_update, constants:dispatch_event_atom(<<"GUILD_NAMEPLATES_UPDATE">>)
    ),
    ?assertEqual(
        <<"GUILD_NAMEPLATES_UPDATE">>, constants:dispatch_event_atom(guild_nameplates_update)
    ),
    ?assertEqual(
        <<"GUILD_NAMEPLATES_UPDATE">>,
        gateway_handler_encode:dispatch_event_name(guild_nameplates_update)
    ).

%% A passive session in a large guild still gets the banner list, as for soundboard sounds:
%% the picker keeps every community's list fresh from this event.

passive_session_forwards_guild_nameplates_update_test() ->
    Session = passive_session(),
    LargeGuild = #{member_count => 5000},
    ?assert(session_passive:is_passive(?GUILD_ID, Session)),
    ?assertNot(session_passive:is_small_guild(LargeGuild)),
    ?assertNot(
        session_passive:should_receive_event(
            message_reaction_add, #{}, ?GUILD_ID, Session, LargeGuild
        )
    ),
    ?assert(
        session_passive:should_receive_event(
            guild_soundboard_sound_update, #{}, ?GUILD_ID, Session, LargeGuild
        )
    ),
    Event = event_atoms:normalize(<<"GUILD_NAMEPLATES_UPDATE">>),
    Data = #{<<"guild_id">> => integer_to_binary(?GUILD_ID), <<"nameplates">> => []},
    ?assert(session_passive:should_receive_event(Event, Data, ?GUILD_ID, Session, LargeGuild)).

passive_session() ->
    #{user_id => ?USER_ID, bot => false, active_guilds => sets:new()}.

-endif.
