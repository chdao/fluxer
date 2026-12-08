// SPDX-License-Identifier: AGPL-3.0-or-later

//! The "Cosmetics" page (spec 5.8 "Server admin panel"): instance name banners and name fonts.

use crate::{
    acl,
    api::types::{
        CosmeticFont, FONT_MAX_BYTES, FONT_REFUSALS, NAMEPLATE_IMAGE_TYPES, NAMEPLATE_NAME_MAX,
        NAMEPLATE_UPLOAD_MAX_BYTES, Nameplate, PersonalNameplate,
    },
    config::AdminConfig,
    middleware::auth::AuthContext,
    templates::{
        components::{
            badge::{BadgeVariant, badge},
            error_display::error_alert,
            form::{
                FORM_INPUT_CLASS, FORM_LABEL_CLASS, csrf_input, danger_button_for,
                secondary_button_for, submit_button,
            },
            page_container::{card_with_header, page_header},
        },
        layout::admin_layout,
    },
};
use maud::{Markup, PreEscaped, html};

/// The text drawn in each font.
pub const FONT_SAMPLE_TEXT: &str = "Sphinx of black quartz, judge my vow";

/// The rule the API applies to banner images, said before an upload.
pub const BANNER_RULES: &str = "PNG, JPEG, WebP, GIF or a still APNG, at least 320 by 64 pixels and at most 8 MB. Animated GIF and animated WebP banners are accepted; an animated APNG is refused, so animate with GIF or WebP instead. Animations can last at most 8 seconds and 150 frames. Every banner is stored as a 640 by 128 WebP, cropped from the centre, and its image cannot be changed afterwards.";

/// What happens after a font is disabled or deleted, said next to those actions.
pub const FONT_CACHE_NOTE: &str = "Members stop showing a disabled or deleted font at once on the API process that handled it, and within 10 seconds on the others.";

struct CosmeticsPermissions {
    create: bool,
    update: bool,
    delete: bool,
}

impl CosmeticsPermissions {
    fn from_acls(acls: &[String]) -> Self {
        Self {
            create: acl::has_permission(acls, acl::COSMETICS_CREATE),
            update: acl::has_permission(acls, acl::COSMETICS_UPDATE),
            delete: acl::has_permission(acls, acl::COSMETICS_DELETE),
        }
    }
}

pub fn cosmetics_page(
    config: &AdminConfig,
    auth: &AuthContext,
    nameplates: Option<&[Nameplate]>,
    fonts: Option<&[CosmeticFont]>,
    csrf_token: &str,
) -> Markup {
    let permissions = CosmeticsPermissions::from_acls(auth.acls());
    let content = html! {
        (page_header(
            "Cosmetics",
            Some("Name banners and name fonts that every member of the instance can wear in the member list of any community."),
        ))
        div class="space-y-6" {
            (banners_card(config, nameplates, &permissions, csrf_token))
            @if permissions.create {
                (banner_upload_card(config, csrf_token))
            }
            (fonts_card(config, fonts, &permissions, csrf_token))
            @if permissions.create {
                (font_upload_card(config, csrf_token))
            }
        }
    };
    admin_layout(config, auth, "Cosmetics", "cosmetics", None, content)
}

const ACTION_BUTTON_CLASS: &str = "cursor-pointer rounded-lg px-3 py-2 font-medium text-sm";

/// A banner preview: the still frame, swapped for the animation while the pointer is on it.
pub(crate) fn banner_preview(config: &AdminConfig, nameplate: &Nameplate) -> Markup {
    preview_image(
        nameplate.still_url(&config.media_endpoint),
        nameplate.animated_url(&config.media_endpoint),
    )
}

/// A user's own banner, previewed as an instance banner is (a 320 by 64 image from the media host).
pub(crate) fn personal_banner_preview(
    config: &AdminConfig,
    nameplate: &PersonalNameplate,
) -> Markup {
    preview_image(
        nameplate.still_url(&config.media_endpoint),
        nameplate.animated_url(&config.media_endpoint),
    )
}

fn preview_image(still: Option<String>, animated: Option<String>) -> Markup {
    let Some(still) = still else {
        return html! { span class="text-neutral-500 text-xs" { "No preview" } };
    };
    html! {
        img src=(still) alt="" loading="lazy" width="320" height="64"
            data-still=(still) data-animated=[animated.as_deref()]
            onmouseenter=[animated.as_ref().map(|_| "this.src=this.dataset.animated")]
            onmouseleave=[animated.as_ref().map(|_| "this.src=this.dataset.still")]
            class="h-16 w-80 max-w-full shrink-0 rounded border border-neutral-200 bg-neutral-100 object-cover";
    }
}

fn uploader(nameplate: &Nameplate) -> Option<String> {
    let user = nameplate.user.as_ref()?;
    Some(
        user.global_name
            .clone()
            .filter(|name| !name.trim().is_empty())
            .map_or_else(
                || user.username.clone(),
                |global| format!("{global} ({})", user.username),
            ),
    )
}

pub(crate) fn worn_by_text(nameplate: &Nameplate) -> String {
    match nameplate.worn_by {
        Some(1) => "Worn by 1 member".to_owned(),
        Some(count) => format!("Worn by {count} members"),
        None => "Worn by an unknown number of members".to_owned(),
    }
}

fn banners_card(
    config: &AdminConfig,
    nameplates: Option<&[Nameplate]>,
    permissions: &CosmeticsPermissions,
    csrf_token: &str,
) -> Markup {
    let base = &config.base_path;
    let title = match nameplates {
        Some(list) => format!("Instance banners ({})", list.len()),
        None => "Instance banners".to_owned(),
    };
    card_with_header(
        &title,
        html! {
            p class="mb-4 text-sm text-neutral-600" {
                "Any member can wear an instance banner in any community. Deleting a banner removes it from everyone wearing it. Community banners are on each guild's Banners tab."
            }
            @match nameplates {
                None => (error_alert("Failed to load the instance banners.")),
                Some([]) => p class="text-sm text-neutral-500" { "No instance banners yet." },
                Some(list) => {
                    div class="divide-y divide-neutral-100" data-section="banners" {
                        @for nameplate in list {
                            div class="flex flex-col gap-3 py-4 first:pt-0 last:pb-0" data-nameplate=(nameplate.id) {
                                (banner_preview(config, nameplate))
                                div class="flex min-w-0 flex-col gap-1" {
                                    div class="flex items-center gap-2" {
                                        span class="font-medium text-neutral-900" { (nameplate.name) }
                                        @if nameplate.animated {
                                            (badge("Animated", BadgeVariant::Default))
                                        }
                                    }
                                    span class="text-sm text-neutral-600" data-worn-by { (worn_by_text(nameplate)) }
                                    @if let Some(uploader) = uploader(nameplate) {
                                        span class="text-neutral-500 text-xs" { "Uploaded by " (uploader) }
                                    }
                                    span class="font-mono text-neutral-500 text-xs" { (nameplate.id) }
                                }
                                @if permissions.update || permissions.delete {
                                    div class="flex flex-wrap items-start gap-2" {
                                        @if permissions.update {
                                            details class="rounded-lg border border-neutral-200 open:basis-full" {
                                                summary class=(ACTION_BUTTON_CLASS) {
                                                    "Rename" span class="sr-only" { ", " (nameplate.name) }
                                                }
                                                form method="post" action={(base) "/cosmetics/nameplates/" (nameplate.id)}
                                                    class="flex flex-col gap-3 border-neutral-200 border-t p-3" {
                                                    (csrf_input(csrf_token))
                                                    (name_field(&format!("banner-{}-name", nameplate.id), "Name", &nameplate.name))
                                                    div { (submit_button("Save name")) }
                                                }
                                            }
                                        }
                                        @if permissions.delete {
                                            form method="post" action={(base) "/cosmetics/nameplates/" (nameplate.id) "/delete"}
                                                onsubmit="return confirm('Delete this banner? Everyone wearing it stops showing it.')" {
                                                (csrf_input(csrf_token))
                                                (danger_button_for("Delete banner", &nameplate.name))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        },
    )
}

fn name_field(id: &str, label: &str, value: &str) -> Markup {
    html! {
        label class="flex flex-col gap-1" for=(id) {
            span class=(FORM_LABEL_CLASS) { (label) }
            input type="text" id=(id) name="name" value=(value) required
                minlength="2" maxlength=(NAMEPLATE_NAME_MAX) class=(FORM_INPUT_CLASS);
            span class="text-neutral-500 text-xs" { "From 2 to 32 characters." }
        }
    }
}

fn file_size_check(max_bytes: usize, message: &str) -> String {
    format!(
        "this.setCustomValidity(this.files[0] && this.files[0].size > {max_bytes} ? '{message}' : '')"
    )
}

fn banner_upload_card(config: &AdminConfig, csrf_token: &str) -> Markup {
    card_with_header(
        "Upload a banner",
        html! {
            form method="post" enctype="multipart/form-data" data-upload="banner"
                action={(config.base_path) "/cosmetics/nameplates?_csrf=" (csrf_token)}
                class="flex flex-col gap-3" {
                (name_field("banner-new-name", "Name", ""))
                label class="flex flex-col gap-1" for="banner-new-image" {
                    span class=(FORM_LABEL_CLASS) { "Image" }
                    input type="file" id="banner-new-image" name="image" required
                        accept=(NAMEPLATE_IMAGE_TYPES.join(",")) class="text-sm"
                        onchange=(file_size_check(NAMEPLATE_UPLOAD_MAX_BYTES, "The image must be at most 8 MB"));
                    span class="text-neutral-500 text-xs" { (BANNER_RULES) }
                }
                div { (submit_button("Upload banner")) }
            }
        },
    )
}

/// The `@font-face` rules for the fonts' samples. Each font is registered under a family name the
/// page makes from its id, and its URL is on the media host only.
fn font_faces(config: &AdminConfig, fonts: &[CosmeticFont]) -> Markup {
    let mut css = String::new();
    for font in fonts {
        let (Some(family), Some(url), Some(format)) = (
            font.css_family(),
            font.file_url(&config.media_endpoint),
            font.css_format(),
        ) else {
            continue;
        };
        if url.contains(['"', '\\', '<', '>', '\n']) {
            continue;
        }
        css.push_str(&format!(
            "@font-face{{font-family:\"{family}\";src:url(\"{url}\") format(\"{format}\");font-display:swap;}}"
        ));
    }
    html! {
        @if !css.is_empty() {
            style { (PreEscaped(css)) }
        }
    }
}

fn fonts_card(
    config: &AdminConfig,
    fonts: Option<&[CosmeticFont]>,
    permissions: &CosmeticsPermissions,
    csrf_token: &str,
) -> Markup {
    let base = &config.base_path;
    let title = match fonts {
        Some(list) => format!("Name fonts ({})", list.len()),
        None => "Name fonts".to_owned(),
    };
    card_with_header(
        &title,
        html! {
            p class="mb-4 text-sm text-neutral-600" {
                "Members can show their name in the member list in one of these fonts. A disabled font is hidden from pickers and from everyone wearing it. Deleting a font also removes it from everyone wearing it."
            }
            @if permissions.update || permissions.delete {
                p class="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800" data-font-cache-note {
                    (FONT_CACHE_NOTE)
                }
            }
            @match fonts {
                None => (error_alert("Failed to load the name fonts.")),
                Some([]) => p class="text-sm text-neutral-500" { "No name fonts yet." },
                Some(list) => {
                    (font_faces(config, list))
                    div class="divide-y divide-neutral-100" data-section="fonts" {
                        @for font in list {
                            (font_row(config, base, font, permissions, csrf_token))
                        }
                    }
                }
            }
        },
    )
}

fn font_row(
    config: &AdminConfig,
    base: &str,
    font: &CosmeticFont,
    permissions: &CosmeticsPermissions,
    csrf_token: &str,
) -> Markup {
    let sample_style = font
        .css_family()
        .filter(|_| font.file_url(&config.media_endpoint).is_some())
        .map(|family| format!("font-family: \"{family}\", sans-serif"));
    html! {
        div class="flex flex-col gap-3 py-4 first:pt-0 last:pb-0" data-font=(font.id) {
            p class="text-2xl text-neutral-900" style=[sample_style] data-font-sample { (FONT_SAMPLE_TEXT) }
            div class="flex min-w-0 flex-col gap-1" {
                div class="flex items-center gap-2" {
                    span class="font-medium text-neutral-900" { (font.display_name) }
                    (badge(&font.format.to_ascii_uppercase(), BadgeVariant::Default))
                    @if !font.available {
                        (badge("Disabled", BadgeVariant::Default))
                    }
                }
                span class="text-sm text-neutral-600" { "Family: " (font.family) }
                span class="text-sm text-neutral-600" {
                    "Licence: "
                    @if font.licence_url.starts_with("https://") || font.licence_url.starts_with("http://") {
                        a href=(font.licence_url) target="_blank" rel="noopener noreferrer"
                            class="text-blue-600 hover:underline" { (font.licence) }
                    } @else {
                        (font.licence)
                    }
                }
                span class="text-sm text-neutral-600" { "By " (font.attribution) }
                span class="font-mono text-neutral-500 text-xs" { (font.id) }
            }
            @if permissions.update || permissions.delete {
                div class="flex flex-wrap items-start gap-2" {
                    @if permissions.update {
                        details class="rounded-lg border border-neutral-200 open:basis-full" {
                            summary class=(ACTION_BUTTON_CLASS) {
                                "Edit details" span class="sr-only" { ", " (font.display_name) }
                            }
                            form method="post" action={(base) "/cosmetics/fonts/" (font.id)}
                                class="flex flex-col gap-3 border-neutral-200 border-t p-3" {
                                (csrf_input(csrf_token))
                                (font_metadata_fields(&font.id, Some(font)))
                                div { (submit_button("Save details")) }
                            }
                        }
                        form method="post" action={(base) "/cosmetics/fonts/" (font.id) (if font.available { "/disable" } else { "/enable" })} {
                            (csrf_input(csrf_token))
                            (secondary_button_for(if font.available { "Disable font" } else { "Enable font" }, &font.display_name))
                        }
                    }
                    @if permissions.delete {
                        form method="post" action={(base) "/cosmetics/fonts/" (font.id) "/delete"}
                            onsubmit="return confirm('Delete this font? Everyone wearing it stops showing it.')" {
                            (csrf_input(csrf_token))
                            (danger_button_for("Delete font", &font.display_name))
                        }
                    }
                }
            }
        }
    }
}

fn text_field(
    id: &str,
    name: &str,
    label: &str,
    value: &str,
    input_type: &str,
    hint: Option<&str>,
) -> Markup {
    html! {
        label class="flex flex-col gap-1" for=(id) {
            span class=(FORM_LABEL_CLASS) { (label) }
            input type=(input_type) id=(id) name=(name) value=(value) required maxlength="256"
                class=(FORM_INPUT_CLASS);
            @if let Some(hint) = hint {
                span class="text-neutral-500 text-xs" { (hint) }
            }
        }
    }
}

fn font_metadata_fields(prefix: &str, font: Option<&CosmeticFont>) -> Markup {
    let value = |pick: fn(&CosmeticFont) -> &str| font.map_or("", pick);
    html! {
        (text_field(&format!("font-{prefix}-display-name"), "display_name", "Name in the picker",
            value(|font| &font.display_name), "text", None))
        (text_field(&format!("font-{prefix}-licence"), "licence", "Licence",
            value(|font| &font.licence), "text", Some("An SPDX identifier, such as OFL-1.1.")))
        (text_field(&format!("font-{prefix}-licence-url"), "licence_url", "Licence URL",
            value(|font| &font.licence_url), "url", Some("Where the licence text is, starting with https://.")))
        (text_field(&format!("font-{prefix}-attribution"), "attribution", "Attribution",
            value(|font| &font.attribution), "text", Some("Who made the font.")))
    }
}

fn font_upload_card(config: &AdminConfig, csrf_token: &str) -> Markup {
    card_with_header(
        "Upload a font",
        html! {
            form method="post" enctype="multipart/form-data" data-upload="font"
                action={(config.base_path) "/cosmetics/fonts?_csrf=" (csrf_token)}
                class="flex flex-col gap-3" {
                (font_metadata_fields("new", None))
                label class="flex flex-col gap-1" for="font-new-file" {
                    span class=(FORM_LABEL_CLASS) { "Font file" }
                    input type="file" id="font-new-file" name="file" required
                        accept=".ttf,.otf,font/ttf,font/otf" class="text-sm"
                        onchange=(file_size_check(FONT_MAX_BYTES, "Fonts can be at most 1 MiB."));
                    span class="text-neutral-500 text-xs" {
                        "A static TrueType (.ttf) or CFF OpenType (.otf) file of at most 1 MiB, with a PostScript name. The licence, its URL and the attribution are required."
                    }
                }
                details class="text-sm text-neutral-600" {
                    summary class="cursor-pointer font-medium" { "What the server refuses" }
                    ul class="mt-2 list-disc space-y-1 pl-5" data-font-refusals {
                        @for (code, message) in FONT_REFUSALS {
                            li { (message) " " span class="font-mono text-neutral-500 text-xs" { (code) } }
                        }
                    }
                }
                div { (submit_button("Upload font")) }
            }
        },
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{api::types::AdminUser, session::Session};
    use fluxer_common::config::EnvMap;

    pub(crate) fn config() -> AdminConfig {
        AdminConfig::from_env(&EnvMap::from_pairs([
            ("FLUXER_ADMIN_SECRET_KEY_BASE", "secret"),
            ("FLUXER_DOMAIN", "chat.example.test"),
            ("FLUXER_MEDIA_ENDPOINT", "https://media.example.test"),
            ("FLUXER_STORAGE_BACKEND", "filesystem"),
        ]))
        .unwrap()
    }

    pub(crate) fn auth(acls: &[&str]) -> AuthContext {
        let user: AdminUser = serde_json::from_value(serde_json::json!({
            "id": "1", "username": "admin", "discriminator": "0001",
            "avatar": null, "banner": null, "email": null, "global_name": null, "bio": null,
            "pronouns": null, "accent_color": null, "date_of_birth": null, "locale": null,
            "premium_type": null, "premium_since": null, "premium_until": null,
            "premium_grace_ends_at": null, "premium_lifetime_sequence": null,
            "acls": acls,
        }))
        .unwrap();
        AuthContext {
            session: Session {
                user_id: "1".to_owned(),
                access_token: "not-a-token".to_owned(),
                created_at: 0,
            },
            admin_user: Some(user),
            pending_registration_count: None,
            branding: None,
        }
    }

    pub(crate) fn nameplates() -> Vec<Nameplate> {
        serde_json::from_value(serde_json::json!([
            {"id": "1420000000000000001", "guild_id": null, "name": "Sunset", "asset": "1f2e3d4c",
             "animated": false, "worn_by": 3,
             "user": {"id": "7", "username": "maker", "discriminator": "0001", "global_name": null,
                      "avatar": null, "avatar_color": null, "flags": 0}},
            {"id": "1420000000000000002", "guild_id": null, "name": "Sparkles", "asset": "a_9a8b7c6d",
             "animated": true, "worn_by": 1}
        ]))
        .unwrap()
    }

    pub(crate) fn fonts() -> Vec<CosmeticFont> {
        serde_json::from_value(serde_json::json!([
            {"id": "1430000000000000001", "display_name": "Lexend", "family": "Lexend Deca",
             "asset": "9a8b7c6d", "format": "ttf", "licence": "OFL-1.1",
             "licence_url": "https://openfontlicense.org", "attribution": "The Lexend Project",
             "available": true},
            {"id": "1430000000000000002", "display_name": "Serif", "family": "Cosmetics Serif",
             "asset": "1a2b3c4d", "format": "otf", "licence": "OFL-1.1",
             "licence_url": "https://openfontlicense.org", "attribution": "Someone",
             "available": false}
        ]))
        .unwrap()
    }

    fn render(acls: &[&str]) -> String {
        let nameplates = nameplates();
        let fonts = fonts();
        cosmetics_page(
            &config(),
            &auth(acls),
            Some(&nameplates),
            Some(&fonts),
            "csrf-token",
        )
        .into_string()
    }

    #[test]
    fn cosmetics_page_lists_banners_with_preview_and_worn_by() {
        let page = render(&[acl::COSMETICS_LIST]);
        assert!(page.contains("Sunset"));
        assert!(page.contains("Sparkles"));
        assert!(page.contains(
            r#"src="https://media.example.test/nameplates/1420000000000000001/1f2e3d4c.webp""#
        ));
        assert!(
            page.contains(
                r#"data-animated="https://media.example.test/nameplates/1420000000000000002/a_9a8b7c6d.webp?animated=true""#
            ),
            "an animated banner plays on hover"
        );
        assert!(
            page.contains(
                r#"src="https://media.example.test/nameplates/1420000000000000002/9a8b7c6d.webp""#
            ),
            "an animated banner shows its still frame first"
        );
        assert!(page.contains("Worn by 3 members"));
        assert!(page.contains("Worn by 1 member<"));
        assert!(page.contains("Uploaded by maker"));
    }

    #[test]
    fn cosmetics_page_lists_fonts_with_sample_family_licence() {
        let page = render(&[acl::COSMETICS_LIST]);
        assert!(page.contains(
            r#"@font-face{font-family:"fluxer-cosmetic-font-1430000000000000001";src:url("https://media.example.test/cosmetic-fonts/1430000000000000001/9a8b7c6d.ttf") format("truetype")"#
        ));
        assert!(page.contains(
            r#"src:url("https://media.example.test/cosmetic-fonts/1430000000000000002/1a2b3c4d.otf") format("opentype")"#
        ));
        assert!(page.contains(r#"style="font-family: &quot;fluxer-cosmetic-font-1430000000000000001&quot;, sans-serif""#));
        assert!(page.contains(FONT_SAMPLE_TEXT));
        assert!(page.contains("Family: Lexend Deca"));
        assert!(page.contains(r#"href="https://openfontlicense.org""#));
        assert!(page.contains("OFL-1.1"));
        assert!(page.contains("By The Lexend Project"));
        assert!(page.contains("Disabled"));
    }

    #[test]
    fn a_font_with_a_hostile_asset_gets_no_font_face() {
        let mut fonts = fonts();
        fonts[0].asset = "x\");}body{display:none".to_owned();
        fonts[1].format = "woff2".to_owned();
        let page = cosmetics_page(
            &config(),
            &auth(&[acl::COSMETICS_LIST]),
            Some(&[]),
            Some(&fonts),
            "csrf-token",
        )
        .into_string();
        assert!(!page.contains("@font-face"));
        assert!(!page.contains("display:none"));
    }

    #[test]
    fn upload_forms_need_cosmetics_create_and_say_the_rules() {
        let page = render(&[acl::COSMETICS_LIST]);
        assert!(!page.contains(r#"data-upload="banner""#));
        assert!(!page.contains(r#"data-upload="font""#));
        let page = render(&[acl::COSMETICS_LIST, acl::COSMETICS_CREATE]);
        assert!(page.contains(r#"data-upload="banner""#));
        assert!(page.contains(r#"action="/cosmetics/nameplates?_csrf=csrf-token""#));
        assert!(page.contains(r#"action="/cosmetics/fonts?_csrf=csrf-token""#));
        assert!(page.contains(r#"enctype="multipart/form-data""#));
        for (code, message) in FONT_REFUSALS {
            assert!(page.contains(code), "{code} is listed");
            assert!(
                page.contains(&maud::html! { (message) }.into_string()),
                "{code} says its message"
            );
        }
        assert!(page.contains("an animated APNG is refused"));
        assert!(page.contains("Animated GIF and animated WebP banners are accepted"));
        assert!(page.contains("FONT_MISSING_POSTSCRIPT_NAME"));
        assert!(page.contains("with a PostScript name"));
    }

    #[test]
    fn delete_buttons_need_their_acl() {
        let page = render(&[acl::COSMETICS_LIST]);
        assert!(!page.contains("/delete\""));
        assert!(!page.contains("Rename"));
        assert!(!page.contains("/disable\""));
        assert!(!page.contains(FONT_CACHE_NOTE));

        let page = render(&[acl::COSMETICS_LIST, acl::COSMETICS_DELETE]);
        assert!(page.contains(r#"action="/cosmetics/nameplates/1420000000000000001/delete""#));
        assert!(page.contains(r#"action="/cosmetics/fonts/1430000000000000001/delete""#));
        assert!(!page.contains("Rename"));
        assert!(
            page.contains(FONT_CACHE_NOTE),
            "the 10 s note sits next to delete"
        );

        let page = render(&[acl::COSMETICS_LIST, acl::COSMETICS_UPDATE]);
        assert!(!page.contains("/delete\""));
        assert!(page.contains(r#"action="/cosmetics/nameplates/1420000000000000001""#));
        assert!(page.contains(r#"action="/cosmetics/fonts/1430000000000000001/disable""#));
        assert!(page.contains(r#"action="/cosmetics/fonts/1430000000000000002/enable""#));
        assert!(page.contains(FONT_CACHE_NOTE));

        let page = render(&["*"]);
        assert!(page.contains(r#"action="/cosmetics/nameplates/1420000000000000002/delete""#));
    }

    #[test]
    fn a_failed_list_says_so() {
        let page = cosmetics_page(
            &config(),
            &auth(&[acl::COSMETICS_LIST]),
            None,
            None,
            "csrf-token",
        )
        .into_string();
        assert!(page.contains("Failed to load the instance banners."));
        assert!(page.contains("Failed to load the name fonts."));
    }
}
