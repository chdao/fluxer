%% SPDX-License-Identifier: AGPL-3.0-or-later

%% Presence activities ("Playing <name>"): the shape a client may send, and the one
%% activity list a user's sessions add up to. Protocol: fluxer_docs gateway/commands.md and events.md (activity object).
%%
%% Only the shape is checked here. The name's normalisation and moderation, and the
%% started_at time window, are the API's (`validate_activities` RPC), as for custom status.

-module(presence_activities).
-typing([eqwalizer]).

-export([
    parse_input/1,
    merge/1,
    visible/3,
    type_playing/0,
    max_entries/0
]).

-export_type([activity/0, activities/0]).

-define(TYPE_PLAYING, 0).
-define(MAX_ENTRIES, 1).
%% The name limit is the API's: 1-128 UTF-16 code units after the custom-status-text
%% normalisation. 128 code units are at most 384 UTF-8 bytes, so this guard only refuses names
%% the API would refuse too (or ones padded with characters the normalisation strips).
-define(MAX_NAME_BYTES, 384).

-type activity() :: #{binary() => term()}.
-type activities() :: [activity()].

-spec type_playing() -> non_neg_integer().
type_playing() -> ?TYPE_PLAYING.

-spec max_entries() -> pos_integer().
max_entries() -> ?MAX_ENTRIES.

%% The value of an `activities` key as a client sent it.
%% `null` and `[]` clear. Entries of a type other than playing (0) are dropped. Anything
%% else that does not have the shape is `invalid`; callers treat that as a clear, so a
%% refused activity never leaves an older one on display. `started_at` is optional.
%% Unknown keys inside an entry are not kept.
-spec parse_input(term()) -> {ok, activities()} | invalid.
parse_input(null) ->
    {ok, []};
parse_input(List) when is_list(List), length(List) =< ?MAX_ENTRIES ->
    parse_entries(List, []);
parse_input(_) ->
    invalid.

-spec parse_entries([term()], activities()) -> {ok, activities()} | invalid.
parse_entries([], Acc) ->
    {ok, lists:reverse(Acc)};
parse_entries([Entry | Rest], Acc) ->
    case parse_entry(Entry) of
        {ok, Activity} -> parse_entries(Rest, [Activity | Acc]);
        drop -> parse_entries(Rest, Acc);
        invalid -> invalid
    end.

-spec parse_entry(term()) -> {ok, activity()} | drop | invalid.
parse_entry(#{<<"type">> := ?TYPE_PLAYING} = Entry) ->
    parse_playing(Entry);
parse_entry(#{<<"type">> := Type}) when is_integer(Type), Type >= 0 ->
    drop;
parse_entry(_) ->
    invalid.

-spec parse_playing(map()) -> {ok, activity()} | invalid.
parse_playing(#{<<"name">> := Name} = Entry) when
    is_binary(Name), byte_size(Name) > 0, byte_size(Name) =< ?MAX_NAME_BYTES
->
    Base = #{<<"type">> => ?TYPE_PLAYING, <<"name">> => Name},
    case maps:get(<<"started_at">>, Entry, null) of
        null ->
            {ok, Base};
        StartedAt when is_integer(StartedAt), StartedAt >= 0 ->
            {ok, Base#{<<"started_at">> => StartedAt}};
        _ ->
            invalid
    end;
parse_playing(_) ->
    invalid.

%% The activities others see for a user: those of the session that set its activities
%% most recently, among the sessions that show as online, idle or dnd. A session that is
%% invisible (or offline, e.g. waiting to resume) contributes none.
-spec merge(map()) -> activities().
merge(Sessions) when is_map(Sessions) ->
    Candidates = [
        {activities_seq(Session), Activities}
     || Session <- maps:values(Sessions),
        is_map(Session),
        counts(maps:get(status, Session, offline)),
        Activities <- [session_activities(Session)],
        Activities =/= []
    ],
    case Candidates of
        [] ->
            [];
        _ ->
            {_Seq, Latest} = lists:max(Candidates),
            Latest
    end;
merge(_) ->
    [].

%% What goes into a presence object: nothing while the user shows as offline or invisible,
%% or when the account is profile-restricted.
-spec visible(binary(), boolean(), term()) -> activities().
visible(<<"offline">>, _ProfileRestricted, _Activities) ->
    [];
visible(<<"invisible">>, _ProfileRestricted, _Activities) ->
    [];
visible(_StatusBin, true, _Activities) ->
    [];
visible(_StatusBin, false, Activities) ->
    case parse_input(Activities) of
        {ok, Parsed} -> Parsed;
        invalid -> []
    end.

-spec counts(term()) -> boolean().
counts(online) -> true;
counts(idle) -> true;
counts(dnd) -> true;
counts(_) -> false.

-spec activities_seq(map()) -> integer().
activities_seq(Session) ->
    case maps:get(activities_seq, Session, 0) of
        Seq when is_integer(Seq) -> Seq;
        _ -> 0
    end.

-spec session_activities(map()) -> activities().
session_activities(Session) ->
    case maps:get(activities, Session, []) of
        List when is_list(List) -> [A || A <- List, is_map(A)];
        _ -> []
    end.
