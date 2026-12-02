%% SPDX-License-Identifier: AGPL-3.0-or-later

-module(guild_tags_features_tests).
-typing([eqwalizer]).
-ifdef(TEST).
-include_lib("eunit/include/eunit.hrl").

%% Community tags at the gateway (charles/fluxer-native#1530): READY lists `guild_tags` only when
%% the API's session data opts in and does not turn it off; a user's `tag` passes through every
%% path that normalises users (members, presences, READY's users, the session's own user, user
%% update comparisons) with only its known keys; GUILD_TAG_UPDATE is a known event that passive
%% sessions receive too. The JSON files are those in packages/constants/fixtures/guild_tags/.

-define(FIXTURES, ["packages", "constants", "fixtures", "guild_tags"]).
-define(ALWAYS_ON, [<<"presence_activities">>, <<"member_cosmetics">>, <<"game_icons">>]).
-define(GUILD_ID, 1530000000000000001).
-define(USER_ID, 1530000000000000010).

ready_lists_guild_tags_only_on_opt_in_test() ->
    ?assertEqual(?ALWAYS_ON, session_ready_dispatch:gateway_features(#{})),
    ?assertEqual(
        ?ALWAYS_ON ++ [<<"guild_tags">>],
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"guild_tags">>]
        })
    ),
    ?assertEqual(
        ?ALWAYS_ON,
        session_ready_dispatch:gateway_features(#{
            <<"enabled_gateway_features">> => [<<"guild_tags">>],
            <<"disabled_gateway_features">> => [<<"guild_tags">>]
        })
    ).

ready_matches_fixture_test() ->
    #{<<"gateway_features">> := Expected} = fixture("ready_gateway_features.json"),
    Ready = session_ready_dispatch:build_final_ready_data(
        ready_state(#{
            <<"enabled_gateway_features">> => [
                <<"guild_tags">>, <<"flag_banners">>, <<"personal_nameplates">>
            ]
        }),
        [],
        []
    ),
    ?assertEqual(Expected, maps:get(<<"gateway_features">>, Ready)).

normalize_user_keeps_the_tag_test() ->
    User = fixture("user_with_tag.json"),
    Normalized = user_utils:normalize_user(User),
    ?assertEqual(maps:get(<<"tag">>, User), maps:get(<<"tag">>, Normalized)),
    ?assert(lists:member(<<"tag">>, user_utils:partial_user_fields())).

normalize_user_keeps_a_null_tag_and_leaves_out_an_absent_one_test() ->
    Base = maps:remove(<<"tag">>, fixture("user_with_tag.json")),
    ?assertNot(maps:is_key(<<"tag">>, user_utils:normalize_user(Base))),
    ?assertEqual(null, maps:get(<<"tag">>, user_utils:normalize_user(Base#{<<"tag">> => null}))).

normalize_user_drops_malformed_tags_and_unknown_tag_keys_test() ->
    Base = maps:remove(<<"tag">>, fixture("user_with_tag.json")),
    lists:foreach(
        fun(Bad) ->
            ?assertNot(maps:is_key(<<"tag">>, user_utils:normalize_user(Base#{<<"tag">> => Bad})))
        end,
        [
            <<"CUBE">>,
            42,
            #{<<"text">> => <<"CUBE">>},
            #{<<"guild_id">> => <<"1">>, <<"text">> => <<"A">>, <<"badge">> => <<"x">>}
        ]
    ),
    Extra = #{
        <<"guild_id">> => <<"1">>,
        <<"text">> => <<"A">>,
        <<"badge">> => #{<<"emoji_name">> => <<"x">>, <<"secret">> => 1},
        <<"invite_code">> => <<"leak">>
    },
    ?assertEqual(
        #{
            <<"guild_id">> => <<"1">>,
            <<"text">> => <<"A">>,
            <<"badge">> => #{<<"emoji_name">> => <<"x">>}
        },
        maps:get(<<"tag">>, user_utils:normalize_user(Base#{<<"tag">> => Extra}))
    ).

member_user_tag_passes_through_guild_data_test() ->
    Member = fixture("member_with_tag.json"),
    User = maps:get(<<"user">>, guild_data_normalize:member(Member)),
    ?assertEqual(maps:get(<<"tag">>, maps:get(<<"user">>, Member)), maps:get(<<"tag">>, User)).

dm_recipients_keep_the_tag_test() ->
    User = fixture("user_with_tag.json"),
    Channel = guild_data_normalize:channel(#{
        <<"id">> => <<"1530000000000000500">>,
        <<"type">> => 1,
        <<"recipients">> => [User]
    }),
    [Recipient] = maps:get(<<"recipients">>, Channel),
    ?assertEqual(maps:get(<<"tag">>, User), maps:get(<<"tag">>, Recipient)).

presence_payload_carries_the_tag_test() ->
    User = fixture("user_with_tag.json"),
    Payload = presence_payload:build(User, <<"online">>, false, false, null, []),
    ?assertEqual(maps:get(<<"tag">>, User), maps:get(<<"tag">>, maps:get(<<"user">>, Payload))).

presence_payload_leaves_out_a_null_or_absent_tag_test() ->
    %% A user who wears no tag: their presence's user has no `tag` key (absent = none on a whole
    %% user), never `"tag": null`, whichever way the user data says so.
    User = fixture("user_with_tag.json"),
    lists:foreach(
        fun(Data) ->
            Payload = presence_payload:build(Data, <<"online">>, false, false, null, []),
            PresenceUser = maps:get(<<"user">>, Payload),
            ?assertNot(maps:is_key(<<"tag">>, PresenceUser)),
            ?assertEqual(maps:get(<<"username">>, User), maps:get(<<"username">>, PresenceUser))
        end,
        [User#{<<"tag">> => null}, maps:remove(<<"tag">>, User)]
    ).

a_user_update_presence_leaves_out_a_null_tag_test() ->
    %% The API's USER_UPDATE says `"tag": null` for a user who wears none (or whose profile is
    %% hidden or restricted). The bus between gateway processes keeps that null, so communities
    %% see the tag taken off; the PRESENCE_UPDATE (and the presence it caches) has no `tag` key.
    User = fixture("user_with_tag.json"),
    Cached = presence_payload:build(User, <<"online">>, false, false, null, []),
    Payload = presence_broadcast:user_update_bus_payload(User#{<<"tag">> => null}),
    ?assertEqual(null, maps:get(<<"tag">>, maps:get(<<"user">>, Payload))),
    Merged = presence_broadcast:user_update_presence(Cached, Payload),
    ?assertNot(maps:is_key(<<"tag">>, maps:get(<<"user">>, Merged))),
    ?assertEqual(<<"online">>, maps:get(<<"status">>, Merged)).

a_user_update_with_a_null_tag_takes_the_tag_off_member_copies_test() ->
    %% A community's member copy of a user who took their tag off: the GUILD_MEMBER_UPDATE and the
    %% stored member have no `tag` key (absent = none), never `"tag": null`.
    User = fixture("user_with_tag.json"),
    UserId = binary_to_integer(maps:get(<<"id">>, User)),
    State = member_state(User),
    Payload = #{<<"user">> => User#{<<"tag">> => null}, <<"user_update">> => true},
    {noreply, NewState} = guild_presence:handle_bus_presence(UserId, Payload, State),
    Stored = guild_permissions_check:find_member_by_user_id(UserId, NewState),
    ?assertNot(maps:is_key(<<"tag">>, maps:get(<<"user">>, Stored))),
    MemberUpdate = receive_member_update(),
    ?assertNot(maps:is_key(<<"tag">>, maps:get(<<"user">>, MemberUpdate))),
    ?assertEqual(
        maps:get(<<"username">>, User), maps:get(<<"username">>, maps:get(<<"user">>, MemberUpdate))
    ),
    %% Another `"tag": null` for the now bare member is no change: no member update.
    {noreply, _} = guild_presence:handle_bus_presence(UserId, Payload, NewState),
    ?assertEqual(none, receive_member_update_or_none()).

a_message_author_with_a_null_tag_takes_the_tag_off_member_copies_test() ->
    User = fixture("user_with_tag.json"),
    UserId = binary_to_integer(maps:get(<<"id">>, User)),
    State = member_state(User),
    Message = #{<<"author">> => User#{<<"tag">> => null}},
    NewState = guild_user_data:maybe_update_cached_user_data(message_create, Message, State),
    Stored = guild_permissions_check:find_member_by_user_id(UserId, NewState),
    ?assertNot(maps:is_key(<<"tag">>, maps:get(<<"user">>, Stored))),
    MemberUpdate = receive_member_update(),
    ?assertNot(maps:is_key(<<"tag">>, maps:get(<<"user">>, MemberUpdate))).

a_user_update_without_the_tag_key_keeps_the_held_tag_test() ->
    %% The API leaves `tag` out of a USER_UPDATE only when it could not read tags ("keep the tag
    %% you hold"). The presence replaces its user data with each USER_UPDATE: it keeps the held
    %% tag, or the wearer's presence and member copies would lose it. A null still takes it off.
    User = fixture("user_with_tag.json"),
    State = #{user_id => ?USER_ID, user_data => User, last_published_presence => undefined},
    Renamed = (maps:remove(<<"tag">>, User))#{<<"global_name">> => <<"Ada L">>},
    Kept = maps:get(user_data, presence_update:handle_user_update_event(Renamed, State)),
    ?assertEqual(maps:get(<<"tag">>, User), maps:get(<<"tag">>, Kept)),
    ?assertEqual(<<"Ada L">>, maps:get(<<"global_name">>, Kept)),
    Off = maps:get(
        user_data, presence_update:handle_user_update_event(User#{<<"tag">> => null}, State)
    ),
    ?assertEqual(null, maps:get(<<"tag">>, Off)).

a_restricted_profile_shows_no_tag_test() ->
    %% The API sends null for a hidden or restricted profile; a restricted user's data that still
    %% carries a tag (an API pod from before) loses it here too, in members and presences alike.
    User = (fixture("user_with_tag.json"))#{<<"profile_restricted">> => true},
    ?assertNot(maps:is_key(<<"tag">>, user_utils:normalize_user(User))),
    Payload = presence_payload:build(User, <<"online">>, false, false, null, []),
    ?assertNot(maps:is_key(<<"tag">>, maps:get(<<"user">>, Payload))).

a_restricted_profile_takes_the_tag_off_on_the_bus_test() ->
    %% normalize_user leaves a restricted user's tag out, and an absent key means "unchanged" to
    %% a community: the bus must say null so member copies drop the tag they hold.
    User = (fixture("user_with_tag.json"))#{<<"profile_restricted">> => true},
    Payload = presence_broadcast:user_update_bus_payload(User),
    ?assertEqual(null, maps:get(<<"tag">>, maps:get(<<"user">>, Payload))),
    Held = user_utils:normalize_user_for_others(fixture("user_with_tag.json")),
    ?assert(utils:check_member_user_differs(Held, maps:get(<<"user">>, Payload))).

a_user_as_others_receive_it_never_has_a_null_tag_test() ->
    %% The offline PRESENCE_UPDATE at session end builds its user this way.
    User = (fixture("user_with_tag.json"))#{<<"tag">> => null},
    ?assertNot(maps:is_key(<<"tag">>, user_utils:normalize_user_for_others(User))).

a_tag_change_is_a_user_data_change_test() ->
    User = fixture("user_with_tag.json"),
    Without = maps:remove(<<"tag">>, User),
    Edited = User#{<<"tag">> => (maps:get(<<"tag">>, User))#{<<"text">> => <<"NEW">>}},
    ?assert(utils:check_user_data_differs(User, Edited)),
    ?assert(utils:check_user_data_differs(User, User#{<<"tag">> => null})),
    ?assert(utils:check_user_data_differs(Without, User)),
    ?assertNot(utils:check_user_data_differs(User, User)),
    %% A USER_UPDATE without the key (an old API) is no change of the tag.
    ?assertNot(utils:check_user_data_differs(User, Without)).

an_edited_tag_on_the_bus_reaches_member_copies_and_presences_test() ->
    %% The API's edit walk (charles/fluxer-native#1530) sends each wearer's presence a USER_UPDATE
    %% with the community's new text: a community the wearer is in (the tag's or another) replaces
    %% its member copy and sends a member update, and the PRESENCE_UPDATE others receive carries it.
    User = fixture("user_with_tag.json"),
    UserId = binary_to_integer(maps:get(<<"id">>, User)),
    EditedTag = (maps:get(<<"tag">>, User))#{<<"text">> => <<"NEW">>, <<"badge">> => null},
    Edited = User#{<<"tag">> => EditedTag},
    Payload = presence_broadcast:user_update_bus_payload(Edited),
    {noreply, NewState} = guild_presence:handle_bus_presence(UserId, Payload, member_state(User)),
    Stored = guild_permissions_check:find_member_by_user_id(UserId, NewState),
    ?assertEqual(EditedTag, maps:get(<<"tag">>, maps:get(<<"user">>, Stored))),
    ?assertEqual(EditedTag, maps:get(<<"tag">>, maps:get(<<"user">>, receive_member_update()))),
    %% The same edit again (the member update the API sends next to it) is no change.
    {noreply, _} = guild_presence:handle_bus_presence(UserId, Payload, NewState),
    ?assertEqual(none, receive_member_update_or_none()),
    Cached = presence_payload:build(User, <<"online">>, false, false, null, []),
    Merged = presence_broadcast:user_update_presence(Cached, Payload),
    ?assertEqual(EditedTag, maps:get(<<"tag">>, maps:get(<<"user">>, Merged))).

guild_object_tag_and_bit_3_pass_through_test() ->
    Guild = fixture("guild_with_tag.json"),
    #{<<"guild">> := Normalized} = guild_data_normalize:guild_data(#{<<"guild">> => Guild}),
    ?assertEqual(maps:get(<<"tag">>, Guild), maps:get(<<"tag">>, Normalized)),
    ?assertEqual(8, maps:get(<<"nameplate_flags">>, Normalized)),
    Bare = fixture("guild_without_tag.json"),
    #{<<"guild">> := NormalizedBare} = guild_data_normalize:guild_data(#{<<"guild">> => Bare}),
    ?assertEqual(null, maps:get(<<"tag">>, NormalizedBare)).

session_user_data_keeps_the_tag_test() ->
    %% The session's own user (from the API's session data), which its presence publishes.
    User = fixture("user_with_tag.json"),
    Identify = #{properties => #{}, token => <<"token">>},
    Session = session_manager_shard_drain:build_session_data(
        #{}, Identify, 1, self(), <<"session">>, User, ?USER_ID
    ),
    ?assertEqual(maps:get(<<"tag">>, User), maps:get(<<"tag">>, maps:get(user_data, Session))),
    Bare = session_manager_shard_drain:build_session_data(
        #{}, Identify, 1, self(), <<"session">>, User#{<<"tag">> => null}, ?USER_ID
    ),
    ?assertEqual(null, maps:get(<<"tag">>, maps:get(user_data, Bare))).

guild_tag_update_atom_round_trips_test() ->
    ?assertEqual(guild_tag_update, event_atoms:normalize(<<"GUILD_TAG_UPDATE">>)),
    ?assertEqual(guild_tag_update, constants:dispatch_event_atom(<<"GUILD_TAG_UPDATE">>)),
    ?assertEqual(<<"GUILD_TAG_UPDATE">>, constants:dispatch_event_atom(guild_tag_update)),
    ?assertEqual(
        <<"GUILD_TAG_UPDATE">>, gateway_handler_encode:dispatch_event_name(guild_tag_update)
    ).

passive_session_receives_guild_tag_update_test() ->
    Session = #{user_id => ?USER_ID, bot => false, active_guilds => sets:new()},
    LargeGuild = #{member_count => 5000},
    ?assert(session_passive:is_passive(?GUILD_ID, Session)),
    ?assertNot(
        session_passive:should_receive_event(
            message_reaction_add, #{}, ?GUILD_ID, Session, LargeGuild
        )
    ),
    Event = event_atoms:normalize(<<"GUILD_TAG_UPDATE">>),
    Data = fixture("guild_tag_update_event.json"),
    ?assert(session_passive:should_receive_event(Event, Data, ?GUILD_ID, Session, LargeGuild)).

member_state(User) ->
    Member = #{
        <<"user">> => User, <<"roles">> => [], <<"joined_at">> => <<"2026-01-01T00:00:00Z">>
    },
    Data = guild_data_index_members:put_member(Member, #{<<"members">> => #{}}),
    #{
        id => ?GUILD_ID,
        data => Data,
        member_list_subscriptions => guild_member_list_subs:new(),
        sessions => #{}
    }.

receive_member_update_or_none() ->
    receive
        {'$gen_cast', {dispatch, #{event := guild_member_update}}} -> got_one
    after 0 -> none
    end.

receive_member_update() ->
    receive
        {'$gen_cast', {dispatch, #{event := guild_member_update, data := Data}}} -> Data
    after 0 -> error(no_guild_member_update)
    end.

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
