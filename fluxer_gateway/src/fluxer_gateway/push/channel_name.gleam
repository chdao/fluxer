//// Channel names may hold custom emoji tokens, `<:name:id>` or `<a:name:id>`
//// (name 2-32 of `[A-Za-z0-9_]`, id a snowflake). Push notifications are
//// plain text, so each token shows as `:name:` there. Mirrors
//// `channelNamePlainText` in packages/schema/src/primitives/ChannelNameEmoji.ts.

// SPDX-License-Identifier: AGPL-3.0-or-later

import gleam/list
import gleam/option.{type Option}
import gleam/string

pub fn plain(name: String) -> String {
  case string.split_once(name, "<") {
    Error(Nil) -> name
    Ok(#(before, after)) ->
      case token(after) {
        Ok(#(emoji, rest)) -> before <> ":" <> emoji <> ":" <> plain(rest)
        Error(Nil) -> before <> "<" <> plain(after)
      }
  }
}

pub fn plain_option(name: Option(String)) -> Option(String) {
  option.map(name, plain)
}

fn token(after: String) -> Result(#(String, String), Nil) {
  let body = case after {
    "a:" <> rest -> Ok(rest)
    ":" <> rest -> Ok(rest)
    _ -> Error(Nil)
  }
  case body {
    Error(Nil) -> Error(Nil)
    Ok(body) ->
      case string.split_once(body, ":") {
        Error(Nil) -> Error(Nil)
        Ok(#(emoji, rest)) ->
          case valid_name(emoji), string.split_once(rest, ">") {
            True, Ok(#(id, rest)) ->
              case valid_id(id) {
                True -> Ok(#(emoji, rest))
                False -> Error(Nil)
              }
            _, _ -> Error(Nil)
          }
      }
  }
}

fn valid_name(name: String) -> Bool {
  let chars = string.to_graphemes(name)
  let size = list.length(chars)
  size >= 2 && size <= 32 && list.all(chars, is_name_char)
}

fn valid_id(id: String) -> Bool {
  let chars = string.to_graphemes(id)
  let size = list.length(chars)
  case chars {
    ["0", ..] -> False
    _ -> size >= 1 && size <= 20 && list.all(chars, is_digit)
  }
}

fn is_digit(char: String) -> Bool {
  case char {
    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" -> True
    _ -> False
  }
}

fn is_name_char(char: String) -> Bool {
  case char {
    "_" -> True
    _ ->
      is_digit(char)
      || string.contains(
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
        char,
      )
  }
}
