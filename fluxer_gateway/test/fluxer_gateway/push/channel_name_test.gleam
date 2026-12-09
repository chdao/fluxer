// SPDX-License-Identifier: AGPL-3.0-or-later

import fluxer_gateway/push/channel_name
import fluxer_gateway/push/format
import fluxer_gateway/push/markdown
import fluxer_gateway/push/message
import gleam/dict
import gleam/option.{None, Some}

pub fn plain_replaces_tokens_test() {
  let assert ":Dancing_Cat:-lounge 🎉 :blob:" =
    channel_name.plain("<a:Dancing_Cat:98>-lounge 🎉 <:blob:1>")
  let assert "general" = channel_name.plain("general")
  let assert "a<b :blob:" = channel_name.plain("a<b <:blob:12>")
}

pub fn plain_leaves_malformed_tokens_test() {
  let assert "<:x:1>" = channel_name.plain("<:x:1>")
  let assert "<:bad-name:1>" = channel_name.plain("<:bad-name:1>")
  let assert "<:name:0>" = channel_name.plain("<:name:0>")
  let assert "<:name:>" = channel_name.plain("<:name:>")
  let assert "<b:name:1>" = channel_name.plain("<b:name:1>")
  let assert "<:name:1" = channel_name.plain("<:name:1")
  let assert "<:é_name:1>" = channel_name.plain("<:é_name:1>")
}

pub fn plain_option_test() {
  let assert None = channel_name.plain_option(None)
  let assert Some(":blob:") = channel_name.plain_option(Some("<:blob:1>"))
}

pub fn title_uses_plain_channel_names_test() {
  let data = message.MessageData(..message.empty_data(), channel_type: Some(0))
  let assert "ada (#:blob:-chat, Guild)" =
    format.title("ada", data, 5, Some("Guild"), Some("<:blob:1>-chat"))
}

pub fn channel_mentions_use_plain_names_test() {
  let context =
    markdown.PreviewContext(
      preserve_markdown: False,
      hide_spoilers: True,
      include_emoji_names: True,
      include_link_urls: False,
      users: dict.new(),
      user_nicknames: dict.new(),
      roles: dict.new(),
      channels: dict.from_list([#(5, "<a:blob:1>-chat")]),
    )
  let assert "see #:blob:-chat" = markdown.preview("see <#5>", context)
}
