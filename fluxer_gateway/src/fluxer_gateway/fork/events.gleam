// SPDX-License-Identifier: AGPL-3.0-or-later

// The fork's guild events (spec §4.1). The API sends them through
// `guild.dispatch` like any guild event; upstream's dispatch already delivers
// them to active sessions. What the fork adds is the passive bypass: a
// passive session in a large community gets them too, so the soundboard
// picker, name banners and community tags never go stale there.
// `guild/sessions/passive.gleam` calls `passes_passive` from `gate/1` (the
// indexed path) and `bypasses/3` (the reference path).

/// The five guild event names, as `event.normalize` leaves them (uppercase).
pub const guild_events = [
  "GUILD_SOUNDBOARD_SOUND_CREATE",
  "GUILD_SOUNDBOARD_SOUND_UPDATE",
  "GUILD_SOUNDBOARD_SOUND_DELETE",
  "GUILD_NAMEPLATES_UPDATE",
  "GUILD_TAG_UPDATE",
]

/// True when a passive session gets `name` whatever the community's size.
pub fn passes_passive(name: String) -> Bool {
  case name {
    "GUILD_SOUNDBOARD_SOUND_CREATE"
    | "GUILD_SOUNDBOARD_SOUND_UPDATE"
    | "GUILD_SOUNDBOARD_SOUND_DELETE"
    | "GUILD_NAMEPLATES_UPDATE"
    | "GUILD_TAG_UPDATE" -> True
    _ -> False
  }
}
