%% SPDX-License-Identifier: AGPL-3.0-or-later

%% Asks the API to validate a session's activities: the name gets the same normalisation
%% and moderation as a custom status text, started_at must lie in the accepted window.
%% The request carries the client's `steam_app_id`; the answer may carry the stored `icon`
%% and is read with `presence_activities:parse_validated/1`, which drops any app id.

-module(presence_activities_validation).
-typing([eqwalizer]).

-export([validate/2, build_request/2, parse_response/1]).

-spec validate(integer(), presence_activities:activities()) ->
    {ok, presence_activities:activities()} | {error, term()}.
validate(_UserId, []) ->
    {ok, []};
validate(UserId, Activities) when is_list(Activities) ->
    case rpc_client:call(build_request(UserId, Activities)) of
        {ok, Data} -> parse_response(Data);
        {error, _Reason} = Error -> Error
    end.

-spec build_request(integer(), presence_activities:activities()) -> map().
build_request(UserId, Activities) ->
    #{
        <<"type">> => <<"validate_activities">>,
        <<"user_id">> => type_conv:to_binary(UserId),
        <<"activities">> => Activities
    }.

-spec parse_response(term()) -> {ok, presence_activities:activities()} | {error, term()}.
parse_response(#{<<"activities">> := Activities}) ->
    case presence_activities:parse_validated(Activities) of
        {ok, Parsed} -> {ok, Parsed};
        invalid -> {error, invalid_response}
    end;
parse_response(_) ->
    {error, invalid_response}.
