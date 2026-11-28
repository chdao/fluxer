%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(game_icons_features_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

%% READY advertises game icons last, after presence_activities and member_cosmetics.

game_icons_feature_listed_in_order_test() ->
    ?assertEqual(
        [<<"presence_activities">>, <<"member_cosmetics">>, <<"game_icons">>],
        session_ready_dispatch:gateway_features()
    ),
    ?assertEqual(
        [<<"presence_activities">>, <<"member_cosmetics">>],
        session_ready_dispatch:gateway_features(
            #{<<"disabled_gateway_features">> => [<<"game_icons">>]}
        )
    ).

%% The API turns game icons off for the instance when the limit is 0 for everyone; it may
%% turn both features off at once.

ready_leaves_out_both_disabled_features_test() ->
    ?assertEqual(
        [<<"presence_activities">>],
        session_ready_dispatch:gateway_features(
            #{<<"disabled_gateway_features">> => [<<"game_icons">>, <<"member_cosmetics">>]}
        )
    ).

final_ready_drops_game_icons_when_disabled_test() ->
    State = #{
        id => <<"session">>,
        version => 1,
        bot => false,
        guilds => #{},
        collected_guild_states => [],
        collected_sessions => [],
        ready => #{<<"disabled_gateway_features">> => [<<"game_icons">>]}
    },
    Ready = session_ready_dispatch:build_final_ready_data(State, [], []),
    ?assertNot(maps:is_key(<<"disabled_gateway_features">>, Ready)),
    ?assertEqual(
        [<<"presence_activities">>, <<"member_cosmetics">>],
        maps:get(<<"gateway_features">>, Ready)
    ).

-endif.
