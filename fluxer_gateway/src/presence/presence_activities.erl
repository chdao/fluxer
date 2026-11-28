%% SPDX-License-Identifier: AGPL-3.0-or-later

%% Presence activities ("Playing <name>"): the shape a client may send, and the one
%% activity list a user's sessions add up to. Protocol: fluxer_docs gateway/commands.md and events.md (activity object).
%%
%% Only the shape is checked here. The name's normalisation and moderation, and the
%% started_at time window, are the API's (`validate_activities` RPC), as for custom status.
%%
%% Two parsers share the shape rules:
%% - `parse_input/1` reads what a client sent. It keeps a valid `steam_app_id` (so the input
%%   compare and the RPC see it) and never keeps an `icon`: only the API may set one.
%% - `parse_validated/1` reads the API's answer and what goes into a presence object. It keeps
%%   a well-formed `icon` (`{source: "steam", hash: <16 lowercase hex>}`, with an optional
%%   `cover: <16 lowercase hex>`) and never keeps `steam_app_id`: the app id is not republished
%%   to viewers.
%% A bad `steam_app_id` or `icon` drops that key only; the activity stands, as an icon is
%% decoration. A bad `cover` drops the cover only; the icon stands.

-module(presence_activities).
-typing([eqwalizer]).

-export([
    parse_input/1,
    parse_validated/1,
    merge/1,
    visible/3,
    type_playing/0,
    max_entries/0,
    redact_status/1,
    redact/1
]).

-export_type([activity/0, activities/0]).

-define(TYPE_PLAYING, 0).
-define(MAX_ENTRIES, 1).
%% The name limit is the API's: 1-128 UTF-16 code units after the custom-status-text
%% normalisation. 128 code units are at most 384 UTF-8 bytes, so this guard only refuses names
%% the API would refuse too (or ones padded with characters the normalisation strips).
-define(MAX_NAME_BYTES, 384).
-define(STEAM_APP_ID_MAX, 4294967295).
-define(ICON_HASH_BYTES, 16).

-type activity() :: #{binary() => term()}.
-type activities() :: [activity()].
%% `input`: a client's activities; `validated`: the API's answer, as shown to others.
-type mode() :: input | validated.

-spec type_playing() -> non_neg_integer().
type_playing() -> ?TYPE_PLAYING.

-spec max_entries() -> pos_integer().
max_entries() -> ?MAX_ENTRIES.

%% The value of an `activities` key as a client sent it.
%% `null` and `[]` clear. Entries of a type other than playing (0) are dropped. Anything
%% else that does not have the shape is `invalid`; callers treat that as a clear, so a
%% refused activity never leaves an older one on display. `started_at` is optional.
%% `steam_app_id` is kept when it is an integer in 1..4294967295. Other unknown keys inside
%% an entry, `icon` among them, are not kept.
-spec parse_input(term()) -> {ok, activities()} | invalid.
parse_input(Value) ->
    parse(Value, input).

%% The activities as the API validated them, or as stored for a presence object: the same
%% shape rules as `parse_input/1`, but `icon` is kept when well formed and `steam_app_id`
%% is always dropped.
-spec parse_validated(term()) -> {ok, activities()} | invalid.
parse_validated(Value) ->
    parse(Value, validated).

-spec parse(term(), mode()) -> {ok, activities()} | invalid.
parse(null, _Mode) ->
    {ok, []};
parse(List, Mode) when is_list(List), length(List) =< ?MAX_ENTRIES ->
    parse_entries(List, Mode, []);
parse(_, _Mode) ->
    invalid.

-spec parse_entries([term()], mode(), activities()) -> {ok, activities()} | invalid.
parse_entries([], _Mode, Acc) ->
    {ok, lists:reverse(Acc)};
parse_entries([Entry | Rest], Mode, Acc) ->
    case parse_entry(Entry, Mode) of
        {ok, Activity} -> parse_entries(Rest, Mode, [Activity | Acc]);
        drop -> parse_entries(Rest, Mode, Acc);
        invalid -> invalid
    end.

-spec parse_entry(term(), mode()) -> {ok, activity()} | drop | invalid.
parse_entry(#{<<"type">> := ?TYPE_PLAYING} = Entry, Mode) ->
    parse_playing(Entry, Mode);
parse_entry(#{<<"type">> := Type}, _Mode) when is_integer(Type), Type >= 0 ->
    drop;
parse_entry(_, _Mode) ->
    invalid.

-spec parse_playing(map(), mode()) -> {ok, activity()} | invalid.
parse_playing(#{<<"name">> := Name} = Entry, Mode) when
    is_binary(Name), byte_size(Name) > 0, byte_size(Name) =< ?MAX_NAME_BYTES
->
    Base = #{<<"type">> => ?TYPE_PLAYING, <<"name">> => Name},
    case maps:get(<<"started_at">>, Entry, null) of
        null ->
            {ok, with_extra(Entry, Mode, Base)};
        StartedAt when is_integer(StartedAt), StartedAt >= 0 ->
            {ok, with_extra(Entry, Mode, Base#{<<"started_at">> => StartedAt})};
        _ ->
            invalid
    end;
parse_playing(_, _Mode) ->
    invalid.

%% The one optional key each mode keeps: a client's `steam_app_id`, the API's `icon`.
-spec with_extra(map(), mode(), activity()) -> activity().
with_extra(#{<<"steam_app_id">> := AppId}, input, Activity) when
    is_integer(AppId), AppId >= 1, AppId =< ?STEAM_APP_ID_MAX
->
    Activity#{<<"steam_app_id">> => AppId};
with_extra(#{<<"icon">> := Icon}, validated, Activity) ->
    case checked_icon(Icon) of
        {ok, Checked} -> Activity#{<<"icon">> => Checked};
        false -> Activity
    end;
with_extra(_Entry, _Mode, Activity) ->
    Activity.

%% `source` and `hash`, and optionally `cover`; the source is "steam", the hash and the cover
%% 16 lowercase hex characters each. The icon goes out rebuilt from the checked members only,
%% so nothing unchecked from the API reaches viewers. A malformed `cover` is left out and the
%% icon kept; any other member makes the whole icon invalid (as before covers), so an icon
%% with a member this gateway does not know is never shown half-checked.
-spec checked_icon(term()) -> {ok, map()} | false.
checked_icon(#{<<"source">> := <<"steam">>, <<"hash">> := Hash} = Icon) ->
    Known = maps:with([<<"source">>, <<"hash">>, <<"cover">>], Icon),
    case map_size(Known) =:= map_size(Icon) andalso valid_hash(Hash) of
        true -> {ok, with_cover(Icon, #{<<"source">> => <<"steam">>, <<"hash">> => Hash})};
        false -> false
    end;
checked_icon(_) ->
    false.

%% The API's `cover` when it is 16 lowercase hex characters; anything else is left out.
-spec with_cover(map(), map()) -> map().
with_cover(#{<<"cover">> := Cover}, Base) ->
    case valid_hash(Cover) of
        true -> Base#{<<"cover">> => Cover};
        false -> Base
    end;
with_cover(_Icon, Base) ->
    Base.

-spec valid_hash(term()) -> boolean().
valid_hash(Hash) when is_binary(Hash), byte_size(Hash) =:= ?ICON_HASH_BYTES ->
    lowercase_hex(Hash);
valid_hash(_) ->
    false.

-spec lowercase_hex(binary()) -> boolean().
lowercase_hex(<<>>) ->
    true;
lowercase_hex(<<C, Rest/binary>>) when
    (C >= $0 andalso C =< $9) orelse (C >= $a andalso C =< $f)
->
    lowercase_hex(Rest);
lowercase_hex(_) ->
    false.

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
%% or when the account is profile-restricted. Read with `parse_validated/1`, so an `icon`
%% the API set is shown and a `steam_app_id` never is.
-spec visible(binary(), boolean(), term()) -> activities().
visible(<<"offline">>, _ProfileRestricted, _Activities) ->
    [];
visible(<<"invisible">>, _ProfileRestricted, _Activities) ->
    [];
visible(_StatusBin, true, _Activities) ->
    [];
visible(_StatusBin, false, Activities) ->
    case parse_validated(Activities) of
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

%% `format_status/1` of the presence and session processes: crash reports and
%% `sys:get_status` name the user, so they must not also carry what the user plays (the
%% Steam app id above all). Every `activities` / `activities_input` value, and the list of a
%% `{session_activities, SessionId, Activities}` cast, becomes `{redacted, Count}`; any
%% `steam_app_id` elsewhere (a crash reason, say) becomes `redacted`.
-spec redact_status(map()) -> map().
redact_status(Status) when is_map(Status) ->
    maps:map(fun(_Key, Value) -> redact(Value) end, Status).

%% The same redaction for any term, for `presence_crash_report_filter`.
-spec redact(term()) -> term().
redact(Map) when is_map(Map) ->
    maps:map(fun redact_pair/2, Map);
redact({session_activities, SessionId, Activities}) ->
    {session_activities, SessionId, redacted_list(Activities)};
redact([Head | Tail]) ->
    [redact(Head) | redact(Tail)];
redact(Tuple) when is_tuple(Tuple) ->
    list_to_tuple(redact(tuple_to_list(Tuple)));
redact(Other) ->
    Other.

-spec redact_pair(term(), term()) -> term().
redact_pair(Key, Value) when
    Key =:= activities; Key =:= activities_input; Key =:= <<"activities">>
->
    redacted_list(Value);
redact_pair(<<"steam_app_id">>, _Value) ->
    redacted;
redact_pair(_Key, Value) ->
    redact(Value).

-spec redacted_list(term()) -> {redacted, non_neg_integer()} | redacted.
redacted_list(List) when is_list(List) ->
    {redacted, length(List)};
redacted_list(_) ->
    redacted.
