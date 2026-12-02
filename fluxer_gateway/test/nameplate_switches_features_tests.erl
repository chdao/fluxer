%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(nameplate_switches_features_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

%% The community banner switches (charles/fluxer-native#1541, `nameplate_flags` bits 1 and 4): READY
%% lists `nameplate_switches_external` only when the API's session data opts in and does not turn
%% it off, after the other opt-ins, in the gateway's own order.

-define(FIXTURES, ["packages", "constants", "fixtures", "nameplate_switches"]).
-define(ALWAYS_ON, [<<"presence_activities">>, <<"member_cosmetics">>, <<"game_icons">>]).

ready_lists_the_switches_only_on_opt_in_test() ->
    ?assertEqual(?ALWAYS_ON, session_ready_dispatch:gateway_features(#{})),
    ?assertEqual(
        ?ALWAYS_ON ++ [<<"nameplate_switches_external">>],
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"nameplate_switches_external">>]
        })
    ),
    ?assertEqual(
        ?ALWAYS_ON,
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"nameplate_switches_external">>],
            <<"disabled_gateway_features">> => [<<"nameplate_switches_external">>]
        })
    ),
    ?assertEqual(
        ?ALWAYS_ON ++ [<<"flag_banners">>, <<"guild_tags">>, <<"nameplate_switches_external">>],
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [
                <<"nameplate_switches_external">>, <<"guild_tags">>, <<"flag_banners">>
            ]
        })
    ).

ready_matches_fixture_test() ->
    #{<<"gateway_features">> := Expected} = fixture("ready_gateway_features.json"),
    ?assertEqual(
        Expected,
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [
                <<"personal_nameplates">>,
                <<"flag_banners">>,
                <<"guild_tags">>,
                <<"nameplate_switches_external">>
            ]
        })
    ).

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
