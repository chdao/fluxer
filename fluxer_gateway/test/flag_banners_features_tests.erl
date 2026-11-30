%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(flag_banners_features_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

%% Flag banners at the gateway (charles/fluxer-native#1528): READY lists `flag_banners` only when
%% the API's session data opts in (`enabled_gateway_features`) and does not turn it off
%% (`disabled_gateway_features`); a member's `cosmetics.flag` passes through untouched; a guild's
%% `nameplate_flags` 4 (HIDE_FLAGS) and 5 survive. The JSON files are those in
%% packages/constants/fixtures/flag_banners/, which the API's vitest and the client read too.

-define(FIXTURES, ["packages", "constants", "fixtures", "flag_banners"]).
-define(ALWAYS_ON, [<<"presence_activities">>, <<"member_cosmetics">>, <<"game_icons">>]).

ready_lists_flag_banners_only_on_opt_in_test() ->
    ?assertEqual(?ALWAYS_ON, session_ready_dispatch:gateway_features(#{})),
    ?assertEqual(
        ?ALWAYS_ON ++ [<<"flag_banners">>],
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"flag_banners">>]
        })
    ),
    ?assertEqual(
        ?ALWAYS_ON,
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"flag_banners">>],
            <<"disabled_gateway_features">> => [<<"flag_banners">>]
        })
    ),
    %% An API that opts in only to personal banners (the previous release) gets no flag banners.
    ?assertEqual(
        ?ALWAYS_ON ++ [<<"personal_nameplates">>],
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"personal_nameplates">>]
        })
    ).

both_opt_ins_keep_the_gateway_order_test() ->
    %% The API's order does not matter: READY lists the opt-ins in the gateway's own order.
    ?assertEqual(
        ?ALWAYS_ON ++ [<<"personal_nameplates">>, <<"flag_banners">>],
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"flag_banners">>, <<"personal_nameplates">>]
        })
    ),
    ?assertEqual(
        ?ALWAYS_ON ++ [<<"flag_banners">>],
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"flag_banners">>, <<"personal_nameplates">>],
            <<"disabled_gateway_features">> => [<<"personal_nameplates">>]
        })
    ).

ready_matches_fixture_test() ->
    #{<<"gateway_features">> := Expected} = fixture("ready_gateway_features.json"),
    Ready = session_ready_dispatch:build_final_ready_data(
        ready_state(#{
            <<"enabled_gateway_features">> => [<<"personal_nameplates">>, <<"flag_banners">>]
        }),
        [],
        []
    ),
    ?assertEqual(Expected, maps:get(<<"gateway_features">>, Ready)),
    ?assertNot(maps:is_key(<<"enabled_gateway_features">>, Ready)).

member_cosmetics_flag_key_passes_through_test() ->
    Member = fixture("member_with_flag.json"),
    Cosmetics = maps:get(<<"cosmetics">>, guild_data_normalize:member(Member)),
    ?assertEqual(<<"CA">>, maps:get(<<"flag">>, Cosmetics)),
    ?assertEqual(
        #{<<"id">> => <<"1420000000000000501">>, <<"asset">> => <<"1f2e3d4c">>},
        maps:get(<<"nameplate">>, Cosmetics)
    ),
    Subdivision = fixture("member_with_subdivision_flag.json"),
    ?assertEqual(
        <<"CA-QC">>,
        maps:get(<<"flag">>, maps:get(<<"cosmetics">>, guild_data_normalize:member(Subdivision)))
    ).

nameplate_flags_4_and_5_round_trip_test() ->
    lists:foreach(
        fun({Name, Value}) ->
            Guild = fixture(Name),
            ?assertEqual(Value, maps:get(<<"nameplate_flags">>, normalize_guild(Guild)))
        end,
        [{"guild_with_nameplate_flags_4.json", 4}, {"guild_with_nameplate_flags_5.json", 5}]
    ).

normalize_guild(Guild) ->
    #{<<"guild">> := Normalized} = guild_data_normalize:guild_data(#{<<"guild">> => Guild}),
    Normalized.

ready_state(Ready) ->
    #{
        id => <<"session">>,
        version => 1,
        bot => false,
        guilds => #{},
        collected_guild_states => [],
        collected_sessions => [],
        ready => Ready
    }.

fixture(Name) ->
    {ok, Bin} = file:read_file(filename:join([fixtures_dir(), Name])),
    json:decode(Bin).

fixtures_dir() ->
    {ok, Cwd} = file:get_cwd(),
    Starts = [filename:dirname(filename:absname(?FILE)), Cwd],
    case lists:filtermap(fun find_upwards/1, Starts) of
        [Dir | _] -> Dir;
        [] -> error({fixtures_not_found, Starts})
    end.

find_upwards(Dir) ->
    Candidate = filename:join([Dir | ?FIXTURES]),
    case filelib:is_dir(Candidate) of
        true ->
            {true, Candidate};
        false ->
            case filename:dirname(Dir) of
                Dir -> false;
                Parent -> find_upwards(Parent)
            end
    end.

-endif.
