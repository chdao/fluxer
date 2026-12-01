%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(presence_payload).
-typing([eqwalizer]).

-export([build/6]).

-export_type([status/0, custom_status/0]).

-type status() :: online | offline | idle | dnd | invisible | binary().
-type custom_status() :: map() | null.

%% The one place a presence object is built: the presence process (PRESENCE_UPDATE, the
%% presence cache that READY, friends and group DMs read) and the guild process (guild
%% PRESENCE_UPDATE, member list rows, PRESENCE_UPDATE_BULK) both call this.
-spec build(map(), status(), boolean(), boolean(), custom_status(), term()) -> map().
build(UserData, Status, Mobile, Afk, CustomStatus, Activities) ->
    StatusBin = ensure_status_binary(Status),
    #{
        <<"user">> => presence_user(UserData),
        <<"status">> => StatusBin,
        <<"mobile">> => Mobile,
        <<"afk">> => Afk,
        <<"custom_status">> => custom_status_for(
            StatusBin, visible_custom_status(UserData, CustomStatus)
        ),
        <<"activities">> => presence_activities:visible(
            StatusBin, user_utils:profile_restricted(UserData), Activities
        )
    }.

%% The presence's user: a whole user object, so a community tag (charles/fluxer-native#1530) is
%% there only when worn; a `null` tag (the session's own user data says "none" so) is left out.
-spec presence_user(map()) -> map().
presence_user(UserData) ->
    case user_utils:normalize_user(UserData) of
        #{<<"tag">> := null} = User -> maps:remove(<<"tag">>, User);
        User -> User
    end.

-spec visible_custom_status(map(), term()) -> term().
visible_custom_status(UserData, CustomStatus) ->
    case user_utils:profile_restricted(UserData) of
        true -> null;
        false -> CustomStatus
    end.

-spec ensure_status_binary(term()) -> binary().
ensure_status_binary(online) -> <<"online">>;
ensure_status_binary(offline) -> <<"offline">>;
ensure_status_binary(idle) -> <<"idle">>;
ensure_status_binary(dnd) -> <<"dnd">>;
ensure_status_binary(invisible) -> <<"offline">>;
ensure_status_binary(<<"invisible">>) -> <<"offline">>;
ensure_status_binary(Status) when is_binary(Status) -> Status;
ensure_status_binary(_) -> <<"offline">>.

-spec custom_status_for(binary(), term()) -> custom_status().
custom_status_for(<<"offline">>, _CustomStatus) ->
    null;
custom_status_for(<<"invisible">>, _CustomStatus) ->
    null;
custom_status_for(_StatusBin, CustomStatus) ->
    custom_status_expiry:clear_if_expired(normalize_custom_status(CustomStatus)).

-spec normalize_custom_status(term()) -> custom_status().
normalize_custom_status(null) -> null;
normalize_custom_status(CustomStatus) when is_map(CustomStatus) -> CustomStatus;
normalize_custom_status(_) -> null.
