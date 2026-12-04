// SPDX-License-Identifier: AGPL-3.0-or-later

use serde::{Deserialize, Serialize};

/// The largest banner upload the API takes (`nameplate_upload_max_size` default, the asset policy's cap).
pub const NAMEPLATE_UPLOAD_MAX_BYTES: usize = 8 * 1024 * 1024;
/// The largest font file the API takes (`FONT_MAX_BYTES`).
pub const FONT_MAX_BYTES: usize = 1024 * 1024;
/// The banner formats the API decodes. An APNG may come as `image/png` or `image/apng`.
pub const NAMEPLATE_IMAGE_TYPES: &[&str] = &[
    "image/png",
    "image/apng",
    "image/jpeg",
    "image/webp",
    "image/gif",
];
/// The longest banner name the API takes (`NAMEPLATE_NAME` is 2 to 32 characters).
pub const NAMEPLATE_NAME_MAX: usize = 32;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct NameplateUploader {
    pub id: String,
    pub username: String,
    #[serde(default)]
    pub global_name: Option<String>,
}

/// A banner as the admin routes return it (spec 5.4 `Nameplate`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Nameplate {
    pub id: String,
    #[serde(default)]
    pub guild_id: Option<String>,
    pub name: String,
    pub asset: String,
    pub animated: bool,
    #[serde(default)]
    pub user: Option<NameplateUploader>,
    #[serde(default)]
    pub worn_by: Option<u64>,
}

/// True for the ids and hashes we put into URLs and CSS: digits, ASCII letters and `_`.
fn is_path_safe(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

/// `{media}/nameplates/{id}/{hash without a_}.webp`, the still frame of any banner.
fn nameplate_still_url(media_endpoint: &str, id: &str, asset: &str) -> Option<String> {
    let hash = asset.strip_prefix("a_").unwrap_or(asset);
    (is_path_safe(id) && is_path_safe(hash)).then(|| {
        format!(
            "{}/nameplates/{id}/{hash}.webp",
            media_endpoint.trim_end_matches('/')
        )
    })
}

/// `{media}/nameplates/{id}/{a_hash}.webp?animated=true`, for an animated banner only.
fn nameplate_animated_url(
    media_endpoint: &str,
    id: &str,
    asset: &str,
    animated: bool,
) -> Option<String> {
    (animated && is_path_safe(id) && is_path_safe(asset)).then(|| {
        format!(
            "{}/nameplates/{id}/{asset}.webp?animated=true",
            media_endpoint.trim_end_matches('/')
        )
    })
}

impl Nameplate {
    /// `{media}/nameplates/{id}/{hash without a_}.webp`, the still frame.
    pub fn still_url(&self, media_endpoint: &str) -> Option<String> {
        nameplate_still_url(media_endpoint, &self.id, &self.asset)
    }

    /// `{media}/nameplates/{id}/{a_hash}.webp?animated=true`, for an animated banner only.
    pub fn animated_url(&self, media_endpoint: &str) -> Option<String> {
        nameplate_animated_url(media_endpoint, &self.id, &self.asset, self.animated)
    }
}

/// One of a user's own personal name banners, as the admin user response lists it
/// (personal banners spec 5.7 "Admin"). Its pictures are ordinary `nameplates/` paths.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PersonalNameplate {
    pub id: String,
    pub asset: String,
    pub animated: bool,
    pub slot: u32,
}

impl PersonalNameplate {
    /// `{media}/nameplates/{id}/{hash without a_}.webp`, the still frame.
    pub fn still_url(&self, media_endpoint: &str) -> Option<String> {
        nameplate_still_url(media_endpoint, &self.id, &self.asset)
    }

    /// `{media}/nameplates/{id}/{a_hash}.webp?animated=true`, for an animated banner only.
    pub fn animated_url(&self, media_endpoint: &str) -> Option<String> {
        nameplate_animated_url(media_endpoint, &self.id, &self.asset, self.animated)
    }
}

/// An instance font as the admin routes return it (spec 5.4 `Font`, plus `available`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CosmeticFont {
    pub id: String,
    pub display_name: String,
    pub family: String,
    pub asset: String,
    pub format: String,
    pub licence: String,
    pub licence_url: String,
    pub attribution: String,
    #[serde(default = "available_by_default")]
    pub available: bool,
}

fn available_by_default() -> bool {
    true
}

impl CosmeticFont {
    /// `{media}/cosmetic-fonts/{id}/{asset}.{ttf|otf}`, served raw by the media proxy.
    pub fn file_url(&self, media_endpoint: &str) -> Option<String> {
        self.css_format()?;
        (is_path_safe(&self.id) && is_path_safe(&self.asset)).then(|| {
            format!(
                "{}/cosmetic-fonts/{}/{}.{}",
                media_endpoint.trim_end_matches('/'),
                self.id,
                self.asset,
                self.format
            )
        })
    }

    /// The CSS `format()` hint, or None for a format the media proxy does not serve.
    pub fn css_format(&self) -> Option<&'static str> {
        match self.format.as_str() {
            "ttf" => Some("truetype"),
            "otf" => Some("opentype"),
            _ => None,
        }
    }

    /// The CSS family the page registers the file under; never the font's own family, which is
    /// free text from the file.
    pub fn css_family(&self) -> Option<String> {
        is_path_safe(&self.id).then(|| format!("fluxer-cosmetic-font-{}", self.id))
    }
}

/// The metadata an admin can change on a font. `None` leaves a field as it is.
#[derive(Clone, Debug, Default)]
pub struct CosmeticFontUpdate {
    pub display_name: Option<String>,
    pub licence: Option<String>,
    pub licence_url: Option<String>,
    pub attribution: Option<String>,
    pub available: Option<bool>,
}

/// A new font: its file as a data URI and the required licence fields.
#[derive(Clone, Debug)]
pub struct CosmeticFontUpload {
    pub display_name: String,
    pub file: String,
    pub licence: String,
    pub licence_url: String,
    pub attribution: String,
}

/// Each font refusal the API can answer (`INVALID_FORM_BODY`, one reason code per rule), with the
/// API's English message, so the page can say up front what it refuses.
pub const FONT_REFUSALS: &[(&str, &str)] = &[
    (
        "FONT_BAD_MAGIC",
        "Fonts must be static TrueType (.ttf) or CFF OpenType (.otf) files. WOFF, WOFF2 and font collections are not accepted.",
    ),
    ("FONT_TOO_LARGE", "Fonts can be at most 1 MiB."),
    (
        "FONT_TABLE_COUNT",
        "Fonts must have between 6 and 48 tables.",
    ),
    (
        "FONT_TABLE_BOUNDS",
        "A table in this font lies outside the file.",
    ),
    ("FONT_TABLE_OVERLAP", "Tables in this font overlap."),
    (
        "FONT_MISSING_TABLE",
        "Fonts must have the cmap, head, hhea, hmtx, maxp, name, post and OS/2 tables.",
    ),
    (
        "FONT_FORBIDDEN_TABLE",
        "Variable, colour and bitmap fonts are not accepted.",
    ),
    (
        "FONT_TOO_MANY_GLYPHS",
        "Fonts can have at most 20,000 glyphs.",
    ),
    (
        "FONT_BAD_FAMILY",
        "Fonts must name a printable family of at most 64 characters.",
    ),
    (
        "FONT_RESERVED_FAMILY",
        "This font's family name is reserved.",
    ),
    (
        "FONT_DUPLICATE_FAMILY",
        "Another instance font already uses this family name.",
    ),
    (
        "FONT_EMBEDDING_RESTRICTED",
        "This font's licence does not allow embedding.",
    ),
    (
        "FONT_MISSING_POSTSCRIPT_NAME",
        "Fonts must have a PostScript name (name ID 6) in a Unicode or Macintosh Roman encoding.",
    ),
    (
        "FONT_SANITIZER_REJECTED",
        "The OpenType Sanitizer refused this font: a table or its glyph outlines are malformed.",
    ),
    (
        "FONT_LICENCE_REQUIRED",
        "A licence, a licence URL and an attribution are required.",
    ),
];
