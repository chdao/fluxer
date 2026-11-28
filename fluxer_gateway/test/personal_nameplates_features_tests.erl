%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(personal_nameplates_features_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

%% Personal name banners at the gateway: READY lists `personal_nameplates` only when the API's
%% session data opts in (`enabled_gateway_features`) and does not turn it off
%% (`disabled_gateway_features`), so an old API behind a new gateway never advertises routes it
%% lacks; and a guild's `nameplate_flags` reaches clients as an integer with every bit kept.
%% The JSON files are those in packages/constants/fixtures/personal_nameplates/, which the API's
%% vitest and the client read too.

-define(FIXTURES, ["packages", "constants", "fixtures", "personal_nameplates"]).
-define(ALWAYS_ON, [<<"presence_activities">>, <<"member_cosmetics">>, <<"game_icons">>]).
-define(OPT_IN, #{<<"enabled_gateway_features">> => [<<"personal_nameplates">>]}).

%% READY's list.

ready_lists_personal_nameplates_only_on_opt_in_test() ->
    ?assertEqual(?ALWAYS_ON, session_ready_dispatch:gateway_features(#{})),
    ?assertEqual(
        ?ALWAYS_ON ++ [<<"personal_nameplates">>],
        session_ready_dispatch:gateway_features(?OPT_IN)
    ),
    ?assertEqual(
        ?ALWAYS_ON,
        session_ready_dispatch:gateway_features(?OPT_IN#{
            <<"disabled_gateway_features">> => [<<"personal_nameplates">>]
        })
    ),
    ?assertEqual(
        ?ALWAYS_ON,
        session_ready_dispatch:gateway_features(#{<<"enabled_gateway_features">> => <<"x">>})
    ),
    ?assertEqual(
        ?ALWAYS_ON,
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => #{<<"personal_nameplates">> => true}
        })
    ),
    ?assertEqual(
        ?ALWAYS_ON,
        session_ready_dispatch:gateway_features(#{<<"enabled_gateway_features">> => null})
    ).

%% Only the gateway's own opt-in features can be switched on: an unknown name, or an always-on
%% feature named again, changes nothing.
enabled_features_cannot_add_unknown_or_duplicate_names_test() ->
    ?assertEqual(
        ?ALWAYS_ON,
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"something_else">>, <<"game_icons">>]
        })
    ).

%% The opt-in and the always-on switches combine: both can be off at once.
opt_in_and_disabled_always_on_features_combine_test() ->
    ?assertEqual(
        [<<"presence_activities">>, <<"game_icons">>, <<"personal_nameplates">>],
        session_ready_dispatch:gateway_features(?OPT_IN#{
            <<"disabled_gateway_features">> => [<<"member_cosmetics">>]
        })
    ).

enabled_key_never_reaches_ready_test() ->
    Ready = session_ready_dispatch:build_final_ready_data(
        ready_state(?OPT_IN#{<<"disabled_gateway_features">> => [<<"game_icons">>]}), [], []
    ),
    ?assertNot(maps:is_key(<<"enabled_gateway_features">>, Ready)),
    ?assertNot(maps:is_key(<<"disabled_gateway_features">>, Ready)),
    ?assertEqual(
        [<<"presence_activities">>, <<"member_cosmetics">>, <<"personal_nameplates">>],
        maps:get(<<"gateway_features">>, Ready)
    ).

%% The guild field.

nameplate_flags_round_trips_through_the_gateway_test() ->
    Guild = fixture("guild_with_nameplate_flags.json"),
    ?assertEqual(19, maps:get(<<"nameplate_flags">>, Guild)),
    ?assertEqual(19, maps:get(<<"nameplate_flags">>, normalize_guild(Guild))),
    ?assertEqual(
        3, maps:get(<<"nameplate_flags">>, normalize_guild(Guild#{<<"nameplate_flags">> => <<"3">>}))
    ),
    ?assertNot(
        maps:is_key(
            <<"nameplate_flags">>, normalize_guild(Guild#{<<"nameplate_flags">> => null})
        )
    ),
    ?assertNot(
        maps:is_key(<<"nameplate_flags">>, normalize_guild(Guild#{<<"nameplate_flags">> => -1}))
    ),
    Without = normalize_guild(maps:remove(<<"nameplate_flags">>, Guild)),
    ?assertNot(maps:is_key(<<"nameplate_flags">>, Without)).

%% A GUILD_UPDATE is merged into the stored guild, so the API sends `nameplate_flags` as 0 when a
%% community clears it (never leaves it out): the stored guild, and every READY and GUILD_CREATE
%% built from it later, must then say 0.
guild_update_clearing_nameplate_flags_leaves_0_test() ->
    Stored = normalize_guild(fixture("guild_with_nameplate_flags.json")),
    ?assertEqual(19, maps:get(<<"nameplate_flags">>, Stored)),
    Update = normalize_guild(#{
        <<"id">> => maps:get(<<"id">>, Stored),
        <<"owner_id">> => maps:get(<<"owner_id">>, Stored),
        <<"name">> => <<"Renamed">>,
        <<"nameplate_flags">> => 0
    }),
    ?assertEqual(0, maps:get(<<"nameplate_flags">>, Update)),
    #{<<"guild">> := Merged} =
        guild_state_channels:handle_guild_update(Update, #{<<"guild">> => Stored}),
    ?assertEqual(0, maps:get(<<"nameplate_flags">>, Merged)),
    ?assertEqual(<<"Renamed">>, maps:get(<<"name">>, Merged)).

member_cosmetics_personal_key_passes_through_test() ->
    Member = fixture("member_with_personal.json"),
    Normalized = guild_data_normalize:member(Member),
    ?assertEqual(
        #{<<"id">> => <<"1445000000000000001">>, <<"asset">> => <<"a_5d41402a">>,
            <<"personal">> => true},
        maps:get(<<"nameplate">>, maps:get(<<"cosmetics">>, Normalized))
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

%% rebar3 may compile this file from _build, so look upwards from both the source path
%% and the working directory.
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
