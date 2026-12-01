%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(user_utils).
-typing([eqwalizer]).

-export([
    normalize_user/1,
    normalize_user_for_others/1,
    without_null_tag/1,
    partial_user_fields/0,
    profile_restricted/1
]).

-spec partial_user_fields() -> [binary()].
partial_user_fields() ->
    [
        <<"id">>,
        <<"username">>,
        <<"discriminator">>,
        <<"global_name">>,
        <<"avatar">>,
        <<"avatar_color">>,
        <<"bot">>,
        <<"system">>,
        <<"flags">>,
        <<"mention_flags">>,
        <<"tag">>
    ].

-spec normalize_user(map() | term()) -> map().
normalize_user(User) when is_map(User) ->
    Normalized = lists:foldl(
        fun(Key, Acc) -> add_normalized_field(Key, User, Acc) end,
        #{},
        partial_user_fields()
    ),
    case profile_restricted(User) of
        %% A restricted profile shows no display name, avatar or community tag to others.
        true -> maps:remove(<<"tag">>, Normalized#{<<"global_name">> => null, <<"avatar">> => null});
        false -> Normalized
    end;
normalize_user(_) ->
    #{}.

%% A user as others receive it (presences, the user_update bus, member copies): a whole user, so
%% a community tag (charles/fluxer-native#1530) is there only when worn. The API's own-user
%% `"tag": null` ("none") is left out: absent means none on a whole user, and a `null` would
%% break the presence and member contract.
-spec normalize_user_for_others(map() | term()) -> map().
normalize_user_for_others(User) ->
    without_null_tag(normalize_user(User)).

-spec without_null_tag(map()) -> map().
without_null_tag(#{<<"tag">> := null} = User) -> maps:remove(<<"tag">>, User);
without_null_tag(User) -> User.

-spec profile_restricted(map() | term()) -> boolean().
profile_restricted(User) when is_map(User) ->
    type_conv:is_true(maps:get(<<"profile_restricted">>, User, false));
profile_restricted(_) ->
    false.

-spec normalize_field(binary(), term()) -> term() | undefined.
normalize_field(<<"id">>, Value) ->
    snowflake_id:parse(Value);
normalize_field(<<"avatar_color">>, null) ->
    null;
normalize_field(<<"avatar_color">>, Value) ->
    guild_data_normalize_schema:int(Value);
normalize_field(<<"flags">>, Value) ->
    bitset:parse(Value);
normalize_field(<<"mention_flags">>, Value) ->
    bitset:parse(Value);
normalize_field(<<"tag">>, Value) ->
    normalize_tag(Value);
normalize_field(_Key, Value) ->
    Value.

%% The community tag a user wears (community tags, charles/fluxer-native#1530):
%% `{guild_id, text, badge}`, or null when the API says it was taken off. Passed through
%% with only its known keys; anything else is dropped (undefined), never forwarded raw.
-spec normalize_tag(term()) -> map() | null | undefined.
normalize_tag(null) ->
    null;
normalize_tag(#{<<"guild_id">> := GuildId, <<"text">> := Text} = Tag) when
    is_binary(GuildId), is_binary(Text)
->
    case normalize_tag_badge(maps:get(<<"badge">>, Tag, null)) of
        invalid -> undefined;
        Badge -> #{<<"guild_id">> => GuildId, <<"text">> => Text, <<"badge">> => Badge}
    end;
normalize_tag(_) ->
    undefined.

-spec normalize_tag_badge(term()) -> map() | null | invalid.
normalize_tag_badge(null) ->
    null;
normalize_tag_badge(Badge) when is_map(Badge) ->
    maps:with([<<"emoji_id">>, <<"emoji_name">>, <<"animated">>], Badge);
normalize_tag_badge(_) ->
    invalid.

-spec add_normalized_field(binary(), map(), map()) -> map().
add_normalized_field(Key, User, Acc) ->
    case maps:get(Key, User, undefined) of
        undefined -> Acc;
        Value -> maybe_add_normalized_field(Key, normalize_field(Key, Value), Acc)
    end.

-spec maybe_add_normalized_field(binary(), term(), map()) -> map().
maybe_add_normalized_field(_Key, undefined, Acc) ->
    Acc;
maybe_add_normalized_field(Key, Normalized, Acc) ->
    Acc#{Key => Normalized}.
