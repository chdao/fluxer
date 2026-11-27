// SPDX-License-Identifier: AGPL-3.0-or-later

//! A guild's name banners (spec 5.8): the instance admin can delete any of them under
//! `asset:purge`. Deleting one removes it from every member wearing it, in any community.

use crate::{
    api::types::{GuildInfo, Nameplate},
    config::AdminConfig,
    templates::{
        components::{
            badge::{BadgeVariant, badge},
            error_display::error_alert,
            form::{csrf_input, danger_button_for},
            page_container::card_with_header,
        },
        pages::cosmetics::{banner_preview, worn_by_text},
    },
};
use maud::{Markup, html};

/// `nameplates` is None when the list failed to load.
pub fn banners_tab(
    config: &AdminConfig,
    guild: &GuildInfo,
    nameplates: Option<&[Nameplate]>,
    csrf_token: &str,
) -> Markup {
    let base = &config.base_path;
    let title = match nameplates {
        Some(list) => format!("Banners ({})", list.len()),
        None => "Banners".to_owned(),
    };
    card_with_header(
        &title,
        html! {
            p class="mb-4 text-sm text-neutral-600" {
                "Name banners this guild uploaded. Members of other communities can wear them too. Deleting a banner removes it from everyone wearing it."
            }
            @match nameplates {
                None => (error_alert("Failed to load this guild's banners.")),
                Some([]) => p class="text-sm text-neutral-500" { "This guild has no banners." },
                Some(list) => {
                    div class="divide-y divide-neutral-100" data-section="guild-banners" {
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
                                    span class="text-sm text-neutral-600" { (worn_by_text(nameplate)) }
                                    @if let Some(user) = &nameplate.user {
                                        a href={(base) "/users/" (user.id)} class="text-blue-600 text-xs hover:underline" {
                                            "Uploader: " (user.username)
                                        }
                                    }
                                    span class="font-mono text-neutral-500 text-xs" { (nameplate.id) }
                                }
                                form method="post" action={(base) "/guilds/" (guild.id) "?tab=banners&action=delete_nameplate"}
                                    onsubmit="return confirm('Delete this banner? Everyone wearing it, in any community, stops showing it.')" {
                                    (csrf_input(csrf_token))
                                    input type="hidden" name="nameplate_id" value=(nameplate.id);
                                    (danger_button_for("Delete banner", &nameplate.name))
                                }
                            }
                        }
                    }
                }
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        acl,
        templates::pages::{
            cosmetics::tests::{auth, config, nameplates},
            guild_detail::GUILD_TABS,
        },
    };

    fn guild() -> GuildInfo {
        serde_json::from_value(serde_json::json!({
            "id": "1410000000000000001", "name": "Guild", "icon": null, "banner": null,
            "owner_id": "7", "owner_username": null, "owner_global_name": null,
            "owner_discriminator": null, "nsfw_level": null, "nsfw": null,
            "content_warning_level": null, "content_warning_text": null, "description": null,
            "vanity_url_code": null
        }))
        .unwrap()
    }

    #[test]
    fn guild_banners_tab_lists_and_deletes_under_asset_purge() {
        let mut list = nameplates();
        for nameplate in &mut list {
            nameplate.guild_id = Some("1410000000000000001".to_owned());
        }
        let tab = banners_tab(&config(), &guild(), Some(&list), "csrf-token").into_string();
        assert!(tab.contains("Banners (2)"));
        assert!(tab.contains("Sunset"));
        assert!(tab.contains("Worn by 3 members"));
        assert!(tab.contains(
            r#"src="https://media.example.test/nameplates/1420000000000000001/1f2e3d4c.webp""#
        ));
        assert!(tab.contains(
            r#"action="/guilds/1410000000000000001?tab=banners&amp;action=delete_nameplate""#
        ));
        assert!(tab.contains(r#"name="nameplate_id" value="1420000000000000002""#));
        assert!(tab.contains(r#"name="_csrf" value="csrf-token""#));

        assert!(GUILD_TABS.contains(&("banners", "Banners")));
        let page = |acls: &[&str]| {
            crate::templates::pages::guild_detail::guild_tab_visible_for_test(
                "banners",
                &auth(acls),
            )
        };
        assert!(page(&[acl::ASSET_PURGE]));
        assert!(page(&["*"]));
        assert!(!page(&[acl::GUILD_LOOKUP, acl::COSMETICS_LIST]));
    }

    #[test]
    fn a_failed_guild_banner_list_says_so() {
        let tab = banners_tab(&config(), &guild(), None, "csrf-token").into_string();
        assert!(
            tab.contains("Failed to load this guild&#39;s banners.")
                || tab.contains("Failed to load this guild's banners.")
        );
        assert!(!tab.contains("delete_nameplate"));
    }
}
