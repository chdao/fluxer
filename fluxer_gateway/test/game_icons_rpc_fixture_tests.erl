%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(game_icons_rpc_fixture_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

%% The `validate_activities` RPC as both sides see it: the request and the answer are the
%% JSON files in packages/constants/fixtures/game_icons/, which the API's vitest
%% (PresenceActivitiesGameIcons) reads too. A change to either side's shape breaks one of
%% the two tests.

-define(FIXTURES, ["packages", "constants", "fixtures", "game_icons"]).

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

request_fixture_is_what_the_gateway_sends_test() ->
    Request = fixture("validate_activities_request.json"),
    {ok, Parsed} = presence_activities:parse_input(maps:get(<<"activities">>, Request)),
    UserId = binary_to_integer(maps:get(<<"user_id">>, Request)),
    ?assertEqual(Request, presence_activities_validation:build_request(UserId, Parsed)),
    %% The fixture really carries the app id the API resolves.
    ?assertMatch([#{<<"steam_app_id">> := 1145360}], Parsed).

response_fixture_is_read_with_its_icon_test() ->
    Response = fixture("validate_activities_response.json"),
    ?assertEqual(<<"validate_activities">>, maps:get(<<"type">>, Response)),
    Data = maps:get(<<"data">>, Response),
    {ok, Activities} = presence_activities_validation:parse_response(Data),
    ?assertEqual(maps:get(<<"activities">>, Data), Activities),
    ?assertMatch([#{<<"icon">> := #{<<"source">> := <<"steam">>}}], Activities),
    %% The cover the API answers passes through as it is.
    ?assertMatch([#{<<"icon">> := #{<<"cover">> := <<"5e1fa0c2b3d4e5f6">>}}], Activities),
    ?assertEqual([], [A || A <- Activities, maps:is_key(<<"steam_app_id">>, A)]).

-endif.
