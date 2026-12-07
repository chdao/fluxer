%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(unread_counts_features_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

%% Unread counts (fork): READY lists `unread_counts` when the API's session data opts in (it is an
%% opt-in feature, last), and identify flag bit 30 reaches the session RPC as
%% `unread_counts_capable: true`, next to `guild_visits_capable`.

-define(ALWAYS_ON, [<<"presence_activities">>, <<"member_cosmetics">>, <<"game_icons">>]).
-define(API_OPT_INS, [
    <<"personal_nameplates">>,
    <<"flag_banners">>,
    <<"guild_tags">>,
    <<"nameplate_switches_external">>,
    <<"unread_counts">>
]).
-define(UNREAD_COUNTS_BIT, (1 bsl 30)).

gateway_features_lists_unread_counts_test() ->
    Ready = #{<<"enabled_gateway_features">> => ?API_OPT_INS},
    Features = session_ready_dispatch:gateway_features(Ready),
    ?assertEqual(?ALWAYS_ON ++ ?API_OPT_INS, Features),
    ?assertEqual(<<"unread_counts">>, lists:last(Features)),
    %% An API that does not opt in (an older one) gets no `unread_counts` in READY.
    ?assertEqual(?ALWAYS_ON, session_ready_dispatch:gateway_features(#{})),
    ?assertNot(lists:member(<<"unread_counts">>, session_ready_dispatch:gateway_features())).

identify_bit_30_sets_unread_counts_capable_test() ->
    ?assertNot(maps:is_key(<<"unread_counts_capable">>, rpc_request(14))),
    ?assertEqual(
        true, maps:get(<<"unread_counts_capable">>, rpc_request(14 bor ?UNREAD_COUNTS_BIT))
    ),
    ?assertEqual(
        true, maps:get(<<"unread_counts_capable">>, rpc_request(?UNREAD_COUNTS_BIT))
    ),
    ?assertNot(maps:is_key(<<"unread_counts_capable">>, rpc_request(<<"1073741838">>))),
    ?assertNot(maps:is_key(<<"unread_counts_capable">>, rpc_request(-1))),
    %% The other capabilities are untouched by bit 30.
    Both = rpc_request(14 bor ?UNREAD_COUNTS_BIT),
    ?assertEqual(true, maps:get(<<"guild_visits_capable">>, Both)),
    ?assertEqual(true, maps:get(<<"thread_channels_capable">>, Both)).

unread_counts_capable_reads_bit_30_test() ->
    ?assert(session_manager_shard_drain:unread_counts_capable(#{flags => ?UNREAD_COUNTS_BIT})),
    ?assertNot(session_manager_shard_drain:unread_counts_capable(#{flags => 14})),
    ?assertNot(session_manager_shard_drain:unread_counts_capable(#{})),
    ?assertNot(session_manager_shard_drain:unread_counts_capable(#{flags => <<"x">>})).

rpc_request(Flags) ->
    session_manager_shard_drain:build_session_rpc_request(
        #{
            identify_data => #{token => <<"token">>, properties => #{}, flags => Flags},
            version => 1
        },
        <<"127.0.0.1">>
    ).

-endif.
