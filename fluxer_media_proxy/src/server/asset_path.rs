// SPDX-License-Identifier: AGPL-3.0-or-later

use crate::{
    asset_hash::AssetHash,
    constants::{AssetExtension, AssetKind, OPERATOR_WALL_PATH_PREFIX},
    storage::safe_key,
};
use std::fmt;

pub(in crate::server) struct ParsedAssetPath {
    pub(in crate::server) storage_key: String,
    pub(in crate::server) original_ext: AssetExtension,
    pub(in crate::server) hash: String,
    pub(in crate::server) kind: AssetKind,
    pub(in crate::server) forced_output_format: Option<AssetExtension>,
}

pub(in crate::server) fn parse_standard_asset_path(path: &str) -> Option<ParsedAssetPath> {
    let mut parts = canonical_public_path(path)?.split('/');
    let prefix = parts.next()?;
    let owner_key = parts.next()?;
    let filename = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let kind = match prefix {
        "avatars" => AssetKind::Avatar,
        "icons" => AssetKind::GuildIcon,
        "branding" | "branding-backdrops" => AssetKind::Branding,
        "custom-badges" => AssetKind::Branding,
        "banners" => AssetKind::Banner,
        "splashes" => AssetKind::Splash,
        "embed-splashes" => AssetKind::EmbedSplash,
        "role-icons" => AssetKind::RoleIcon,
        "nameplates" => AssetKind::Nameplate,
        GAME_ICON_PREFIX => AssetKind::GameIcon,
        _ => return None,
    };
    if !valid_asset_owner_key(prefix, owner_key) {
        return None;
    }
    if kind == AssetKind::GameIcon && !valid_game_icon_filename(filename) {
        return None;
    }
    let parsed = parse_asset_filename(filename)?;
    let storage_hash = AssetHash::parse(parsed.hash).digest();
    Some(ParsedAssetPath {
        storage_key: format!("{prefix}/{owner_key}/{storage_hash}"),
        original_ext: parsed.ext,
        hash: parsed.hash.to_owned(),
        kind,
        forced_output_format: None,
    })
}

pub(in crate::server) fn parse_guild_member_asset_path(path: &str) -> Option<ParsedAssetPath> {
    let mut parts = canonical_public_path(path)?.split('/');
    if parts.next()? != "guilds" {
        return None;
    }
    let guild_id = SnowflakeId::parse(parts.next()?)?;
    if parts.next()? != "users" {
        return None;
    }
    let user_id = SnowflakeId::parse(parts.next()?)?;
    let prefix = parts.next()?;
    let filename = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let kind = match prefix {
        "avatars" => AssetKind::Avatar,
        "banners" => AssetKind::Banner,
        _ => return None,
    };
    let parsed = parse_asset_filename(filename)?;
    let storage_hash = AssetHash::parse(parsed.hash).digest();
    Some(ParsedAssetPath {
        storage_key: format!("guilds/{guild_id}/users/{user_id}/{prefix}/{storage_hash}"),
        original_ext: parsed.ext,
        hash: parsed.hash.to_owned(),
        kind,
        forced_output_format: None,
    })
}

pub(in crate::server) fn parse_simple_asset_path(
    path: &str,
    kind: AssetKind,
) -> Option<ParsedAssetPath> {
    let expected_prefix = match kind {
        AssetKind::Emoji => "emojis",
        AssetKind::Sticker => "stickers",
        _ => return None,
    };
    let mut parts = canonical_public_path(path)?.split('/');
    let prefix = parts.next()?;
    if prefix != expected_prefix {
        return None;
    }
    let filename = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let parsed = parse_asset_filename(filename)?;
    let id = SnowflakeId::parse(parsed.hash)?;
    Some(ParsedAssetPath {
        storage_key: format!("{prefix}/{id}"),
        original_ext: parsed.ext,
        hash: parsed.hash.to_owned(),
        kind,
        forced_output_format: (kind == AssetKind::Sticker).then_some(AssetExtension::Webp),
    })
}

/// What a raw asset is, which decides how it is answered.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::server) enum RawAssetFamily {
    /// Entrance and soundboard audio: the stored content type is served.
    Sound,
    /// Instance cosmetics fonts: a fixed font content type and immutable caching.
    CosmeticFont,
}

struct RawAssetPrefix {
    prefix: &'static str,
    family: RawAssetFamily,
    /// The accepted extensions, matched exactly (no case folding).
    extensions: &'static [&'static str],
}

/// Raw stored objects served verbatim, never transformed:
/// `entrance-sounds/{user_id}/…`, `soundboard-sounds/{guild_id}/…` and
/// `cosmetic-fonts/{font_id}/{hash}.{ttf|otf}`.
const RAW_ASSET_PREFIXES: [RawAssetPrefix; 3] = [
    RawAssetPrefix {
        prefix: "entrance-sounds",
        family: RawAssetFamily::Sound,
        extensions: &SOUND_EXTENSIONS,
    },
    RawAssetPrefix {
        prefix: "soundboard-sounds",
        family: RawAssetFamily::Sound,
        extensions: &SOUND_EXTENSIONS,
    },
    RawAssetPrefix {
        prefix: "cosmetic-fonts",
        family: RawAssetFamily::CosmeticFont,
        extensions: &["ttf", "otf"],
    },
];

const SOUND_EXTENSIONS: [&str; 4] = ["mp3", "ogg", "m4a", "wav"];

#[cfg(test)]
const SOUND_PATH_PREFIXES: [&str; 2] = ["entrance-sounds", "soundboard-sounds"];

pub(in crate::server) struct RawAssetPath {
    pub(in crate::server) storage_key: String,
    pub(in crate::server) family: RawAssetFamily,
    ext: &'static str,
}

impl RawAssetPath {
    /// The content type the response carries, or `None` to keep the stored one.
    pub(in crate::server) fn content_type(&self) -> Option<&'static str> {
        match (self.family, self.ext) {
            (RawAssetFamily::CosmeticFont, "ttf") => Some("font/ttf"),
            (RawAssetFamily::CosmeticFont, "otf") => Some("font/otf"),
            _ => None,
        }
    }
}

pub(in crate::server) fn parse_raw_asset_path(path: &str) -> Option<RawAssetPath> {
    let mut parts = canonical_public_path(path)?.split('/');
    let prefix = parts.next()?;
    let entry = RAW_ASSET_PREFIXES
        .iter()
        .find(|entry| entry.prefix == prefix)?;
    let owner_id = parts.next()?;
    let filename = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let owner_ok = match entry.family {
        RawAssetFamily::Sound => {
            !owner_id.is_empty() && owner_id.bytes().all(|b| b.is_ascii_digit())
        }
        RawAssetFamily::CosmeticFont => SnowflakeId::parse(owner_id).is_some(),
    };
    if !owner_ok {
        return None;
    }
    let (hash, ext) = filename.split_once('.')?;
    if hash.is_empty() || !hash.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let ext = *entry.extensions.iter().find(|allowed| **allowed == ext)?;
    Some(RawAssetPath {
        storage_key: format!("{prefix}/{owner_id}/{filename}"),
        family: entry.family,
        ext,
    })
}

const OPERATOR_WALL_AVATAR_SIZES: [u16; 7] = [48, 60, 72, 96, 120, 144, 192];

pub(in crate::server) fn parse_operator_wall_avatar_path(path: &str) -> Option<String> {
    let storage_key = canonical_public_path(path)?;
    let filename = path.strip_prefix(OPERATOR_WALL_PATH_PREFIX)?;
    let (hash, size) = filename.strip_suffix(".webp")?.split_once('-')?;
    if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let parsed_size: u16 = size.parse().ok()?;
    if parsed_size.to_string() != size || !OPERATOR_WALL_AVATAR_SIZES.contains(&parsed_size) {
        return None;
    }
    Some(storage_key.to_owned())
}

struct ParsedAssetFilename<'a> {
    hash: &'a str,
    ext: AssetExtension,
}

fn parse_asset_filename(filename: &str) -> Option<ParsedAssetFilename<'_>> {
    let (hash, ext_raw) = filename.split_once('.')?;
    if hash.is_empty() || ext_raw.is_empty() || ext_raw.contains('.') {
        return None;
    }
    if !hash.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return None;
    }
    if !ext_raw.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    Some(ParsedAssetFilename {
        hash,
        ext: AssetExtension::parse(ext_raw)?,
    })
}

pub(in crate::server) fn asset_filename_hint(asset: &ParsedAssetPath) -> String {
    let hash = AssetHash::parse(&asset.hash).digest();
    format!("{hash}.{}", asset.original_ext.name())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct SnowflakeId(u64);

impl SnowflakeId {
    fn parse(raw: &str) -> Option<Self> {
        if raw.starts_with('0') || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let value = raw.parse::<u64>().ok()?;
        (value > 0).then_some(Self(value))
    }
}

impl fmt::Display for SnowflakeId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

fn valid_asset_owner_key(prefix: &str, owner_key: &str) -> bool {
    if prefix == "branding" || prefix == "branding-backdrops" {
        return !owner_key.is_empty()
            && owner_key.len() <= ASSET_OWNER_KEY_MAX_BYTES
            && owner_key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
    }
    if prefix == GAME_ICON_PREFIX {
        return GAME_ICON_SOURCES.contains(&owner_key);
    }
    SnowflakeId::parse(owner_key).is_some()
}

const ASSET_OWNER_KEY_MAX_BYTES: usize = 128;

const GAME_ICON_PREFIX: &str = "game-icons";

/// The icon sources the API stores under `game-icons/<source>/`, matched exactly.
const GAME_ICON_SOURCES: &[&str] = &["steam"];

const GAME_ICON_HASH_LEN: usize = 16;

/// A game icon is `<16 lowercase hex>.webp`: the API names it by the first 64 bits of the
/// stored WebP's SHA-256, never with an `a_` prefix, and stores nothing else.
fn valid_game_icon_filename(filename: &str) -> bool {
    filename.strip_suffix(".webp").is_some_and(|hash| {
        hash.len() == GAME_ICON_HASH_LEN
            && hash
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn canonical_public_path(path: &str) -> Option<&str> {
    let relative_path = path.strip_prefix('/')?;
    if relative_path.starts_with('/') {
        return None;
    }
    Some(relative_path)
}

#[derive(Debug, thiserror::Error)]
pub(in crate::server) enum StorageKeyDecodeError {
    #[error("decoded storage key is invalid")]
    InvalidKey,
}

pub(in crate::server) fn decode_storage_key(path: &str) -> Result<String, StorageKeyDecodeError> {
    let key = fluxer_common::external_media_path::percent_decode_string(
        path.trim_start_matches('/'),
        false,
    );
    safe_key(&key).map_err(|_| StorageKeyDecodeError::InvalidKey)?;
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_keys_reject_path_changing_escapes_and_empty_components() {
        assert_eq!(
            "attachments/1/2/photo.png",
            decode_storage_key("/attachments/1/2/photo.png").expect("valid storage key")
        );
        assert_eq!(
            "attachments/1/a b.png",
            decode_storage_key("/attachments/1/a%20b.png").expect("valid storage key")
        );
        assert_eq!(
            "attachments/1/photo.png",
            decode_storage_key("/attachments%2F1%2Fphoto.png").expect("valid storage key")
        );
        assert!(matches!(
            decode_storage_key("/attachments/%2E%2E/photo.png"),
            Err(StorageKeyDecodeError::InvalidKey)
        ));
        assert!(matches!(
            decode_storage_key("/attachments//photo.png"),
            Err(StorageKeyDecodeError::InvalidKey)
        ));
        assert!(decode_storage_key("/").is_err());
    }

    #[test]
    fn sound_paths_accept_entrance_and_soundboard_prefixes() {
        for prefix in SOUND_PATH_PREFIXES {
            for ext in ["mp3", "ogg", "m4a", "wav"] {
                assert_eq!(
                    Some(format!("{prefix}/42/abc123def456.{ext}")),
                    parse_sound_path(&format!("/{prefix}/42/abc123def456.{ext}")),
                    "{prefix} {ext}"
                );
            }
            for bad in [
                format!("/{prefix}/42/abc123def456.png"),
                format!("/{prefix}/42/abc123def456"),
                format!("/{prefix}/42/abc123def456.wav.png"),
                format!("/{prefix}/not-an-id/abc123def456.wav"),
                format!("/{prefix}//abc123def456.wav"),
                format!("/{prefix}/42/abc-123.wav"),
                format!("/{prefix}/42/.wav"),
                format!("/{prefix}/42/extra/abc123def456.wav"),
                format!("/{prefix}/42"),
                format!("//{prefix}/42/abc123def456.wav"),
            ] {
                assert!(parse_sound_path(&bad).is_none(), "{bad}");
            }
        }
        assert!(parse_sound_path("/other-sounds/42/abc123def456.wav").is_none());
        assert!(parse_sound_path("/soundboard/42/abc123def456.wav").is_none());
    }

    /// The sound view of the raw allow-list, as the routes used it before fonts joined it.
    fn parse_sound_path(path: &str) -> Option<String> {
        parse_raw_asset_path(path)
            .filter(|raw| raw.family == RawAssetFamily::Sound)
            .map(|raw| raw.storage_key)
    }

    const NAMEPLATE_ID: &str = "1420000000000000001";

    #[test]
    fn parses_nameplate_still_and_animated() {
        let still = parse_standard_asset_path(&format!("/nameplates/{NAMEPLATE_ID}/1f2e3d4c.webp"))
            .expect("still nameplate");
        assert_eq!(AssetKind::Nameplate, still.kind);
        assert_eq!(
            format!("nameplates/{NAMEPLATE_ID}/1f2e3d4c"),
            still.storage_key
        );
        assert_eq!(AssetExtension::Webp, still.original_ext);
        assert!(!AssetHash::parse(&still.hash).is_animated());
        assert!(!crate::server::params::asset_wants_animated(
            &std::collections::HashMap::new(),
            &still.hash
        ));

        let animated =
            parse_standard_asset_path(&format!("/nameplates/{NAMEPLATE_ID}/a_1f2e3d4c.webp"))
                .expect("animated nameplate");
        assert_eq!(AssetKind::Nameplate, animated.kind);
        assert_eq!(
            format!("nameplates/{NAMEPLATE_ID}/1f2e3d4c"),
            animated.storage_key,
            "the still and the animated URL read one stored object"
        );
        assert!(AssetHash::parse(&animated.hash).is_animated());
        let params: std::collections::HashMap<String, String> =
            [("animated".to_owned(), "true".to_owned())].into();
        assert!(crate::server::params::asset_wants_animated(
            &params,
            &animated.hash
        ));
    }

    #[test]
    fn nameplate_owner_must_be_a_snowflake() {
        for owner in [
            "abc",
            "0x1",
            "0",
            "01420000000000000001",
            "123456789012345678901234567890",
            "",
            "-1",
        ] {
            let path = format!("/nameplates/{owner}/1f2e3d4c.webp");
            assert!(parse_standard_asset_path(&path).is_none(), "{path}");
        }
    }

    #[test]
    fn nameplate_path_with_extra_segment_is_refused() {
        for path in [
            format!("/nameplates/{NAMEPLATE_ID}/extra/1f2e3d4c.webp"),
            format!("/nameplates/{NAMEPLATE_ID}/1f2e3d4c.webp/extra"),
            format!("/nameplates/1/{NAMEPLATE_ID}/1f2e3d4c.webp"),
            format!("/nameplates/{NAMEPLATE_ID}"),
            format!("//nameplates/{NAMEPLATE_ID}/1f2e3d4c.webp"),
        ] {
            assert!(parse_standard_asset_path(&path).is_none(), "{path}");
        }
    }

    /// The key the API writes for a personal name banner's picture, shared with the API's vitest
    /// (`PersonalFixtures.test.ts`) through this text file. A personal banner is stored and served
    /// exactly as a community banner is, so the media proxy needs no change for it.
    const SHARED_PERSONAL_NAMEPLATE_STORAGE_KEY: &str =
        include_str!("../../../packages/constants/fixtures/personal_nameplates/storage_key.txt");

    #[test]
    fn personal_banner_key_parses_as_nameplate() {
        let key = SHARED_PERSONAL_NAMEPLATE_STORAGE_KEY.trim_end();
        let (owner_path, digest) = key.rsplit_once('/').expect("key has a digest");

        let still = parse_standard_asset_path(&format!("/{key}.webp")).expect("still banner");
        assert_eq!(AssetKind::Nameplate, still.kind);
        assert_eq!(key, still.storage_key);
        assert_eq!(AssetExtension::Webp, still.original_ext);
        assert!(!crate::server::params::asset_wants_animated(
            &std::collections::HashMap::new(),
            &still.hash
        ));

        let animated = parse_standard_asset_path(&format!("/{owner_path}/a_{digest}.webp"))
            .expect("animated banner");
        assert_eq!(AssetKind::Nameplate, animated.kind);
        assert_eq!(
            key, animated.storage_key,
            "the still and the animated URL read the one stored object"
        );
        let params: std::collections::HashMap<String, String> =
            [("animated".to_owned(), "true".to_owned())].into();
        assert!(crate::server::params::asset_wants_animated(
            &params,
            &animated.hash
        ));
    }

    const GAME_ICON_HASH: &str = "3f9c0a7d12e4b8a6";

    #[test]
    fn parses_game_icon_path() {
        let icon = parse_standard_asset_path(&format!("/game-icons/steam/{GAME_ICON_HASH}.webp"))
            .expect("game icon");
        assert_eq!(AssetKind::GameIcon, icon.kind);
        assert_eq!(
            format!("game-icons/steam/{GAME_ICON_HASH}"),
            icon.storage_key
        );
        assert_eq!(AssetExtension::Webp, icon.original_ext);
        assert_eq!(GAME_ICON_HASH, icon.hash);
        assert_eq!(None, icon.forced_output_format);
    }

    /// The key the API writes (`gameIconStorageKey` in `GameIconBlobs.ts`), shared with the API's vitest
    /// through this text file so neither side can drift from the other.
    const SHARED_GAME_ICON_STORAGE_KEY: &str =
        include_str!("../../../packages/constants/fixtures/game_icons/storage_key.txt");

    #[test]
    fn game_icon_storage_key_is_the_one_the_api_writes() {
        let key = SHARED_GAME_ICON_STORAGE_KEY.trim_end();
        let icon = parse_standard_asset_path(&format!("/{key}.webp")).expect("game icon");
        assert_eq!(AssetKind::GameIcon, icon.kind);
        assert_eq!(key, icon.storage_key);
    }

    #[test]
    fn game_icon_owner_must_be_a_listed_source() {
        for owner in [
            NAMEPLATE_ID,
            "Steam",
            "STEAM",
            "epic",
            "..",
            ".",
            "",
            "steam2",
        ] {
            let path = format!("/game-icons/{owner}/{GAME_ICON_HASH}.webp");
            assert!(parse_standard_asset_path(&path).is_none(), "{path}");
        }
    }

    #[test]
    fn game_icon_hash_must_be_16_lowercase_hex() {
        for filename in [
            "3f9c0a7d12e4b8a.webp",
            "3f9c0a7d12e4b8a6f.webp",
            "3F9C0A7D12E4B8A6.webp",
            "3f9c0a7d12E4b8a6.webp",
            "a_3f9c0a7d12e4b8a6.webp",
            "a_3f9c0a7d12e4b8.webp",
            "3f9c0a7d12e4b8g6.webp",
            "3f9c0a7d12e4b8_6.webp",
            "3f9c0a7d12e4b8a6.png",
            "3f9c0a7d12e4b8a6.jpg",
            "3f9c0a7d12e4b8a6.gif",
            "3f9c0a7d12e4b8a6.WEBP",
            "3f9c0a7d12e4b8a6.Webp",
            "3f9c0a7d12e4b8a6",
            "3f9c0a7d12e4b8a6.webp.png",
            ".webp",
        ] {
            let path = format!("/game-icons/steam/{filename}");
            assert!(parse_standard_asset_path(&path).is_none(), "{path}");
        }
        for path in [
            format!("/game-icons/steam/extra/{GAME_ICON_HASH}.webp"),
            format!("/game-icons/steam/{GAME_ICON_HASH}.webp/extra"),
            "/game-icons/steam".to_owned(),
            format!("//game-icons/steam/{GAME_ICON_HASH}.webp"),
        ] {
            assert!(parse_standard_asset_path(&path).is_none(), "{path}");
        }
    }

    #[test]
    fn game_icon_rules_do_not_leak_to_other_prefixes() {
        let avatar = parse_standard_asset_path(&format!("/avatars/{NAMEPLATE_ID}/a_1F2e.png"))
            .expect("avatar hashes keep their own rules");
        assert_eq!(AssetKind::Avatar, avatar.kind);
        assert!(
            parse_standard_asset_path(&format!("/avatars/steam/{GAME_ICON_HASH}.webp")).is_none(),
            "steam is a game icon source, not an avatar owner"
        );
    }

    #[test]
    fn game_icon_size_is_clamped_to_16_128() {
        let size = |raw: &str| {
            crate::constants::clamp_size(
                crate::constants::parse_image_size(Some(raw)),
                AssetKind::GameIcon,
            )
        };
        assert_eq!(16, size("8"));
        assert_eq!(16, size("1"));
        assert_eq!(32, size("32"));
        assert_eq!(64, size("64"));
        assert_eq!(128, size("128"));
        assert_eq!(128, size("129"));
        assert_eq!(128, size("512"));
        assert_eq!(128, size("16384"));
    }

    #[test]
    fn cosmetic_fonts_are_raw_assets_with_their_content_type() {
        for (ext, content_type) in [("ttf", "font/ttf"), ("otf", "font/otf")] {
            let raw =
                parse_raw_asset_path(&format!("/cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d.{ext}"))
                    .expect("font path");
            assert_eq!(RawAssetFamily::CosmeticFont, raw.family);
            assert_eq!(
                format!("cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d.{ext}"),
                raw.storage_key
            );
            assert_eq!(Some(content_type), raw.content_type());
        }
        let sound = parse_raw_asset_path("/soundboard-sounds/43/abc123def456.mp3").expect("sound");
        assert_eq!(None, sound.content_type(), "sounds keep their stored type");
    }

    #[test]
    fn cosmetic_fonts_refuse_other_extensions_and_owners() {
        for bad in [
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d.woff"),
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d.woff2"),
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d.ttc"),
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d.svg"),
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d.TTF"),
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d.mp3"),
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d.ttf.png"),
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/9a8b7c6d"),
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/a_9a8b.ttf"),
            format!("/cosmetic-fonts/{NAMEPLATE_ID}/extra/9a8b7c6d.ttf"),
            "/cosmetic-fonts/0/9a8b7c6d.ttf".to_owned(),
            "/cosmetic-fonts/abc/9a8b7c6d.ttf".to_owned(),
            "/cosmetic-fonts/123456789012345678901234567890/9a8b7c6d.ttf".to_owned(),
            "/entrance-sounds/42/abc123def456.ttf".to_owned(),
        ] {
            assert!(parse_raw_asset_path(&bad).is_none(), "{bad}");
        }
    }
}
