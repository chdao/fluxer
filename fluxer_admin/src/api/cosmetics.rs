// SPDX-License-Identifier: AGPL-3.0-or-later

//! The admin cosmetics routes (spec 5.4 "Admin routes"): instance banners and fonts, and any
//! community's banners under `asset:purge`.

use crate::api::generated::{snowflake, types as generated_types};

use super::client::{AdminApiClient, ApiResult};
use super::types::{CosmeticFont, CosmeticFontUpdate, CosmeticFontUpload, Nameplate};

impl AdminApiClient {
    pub async fn list_instance_nameplates(&self) -> ApiResult<Vec<Nameplate>> {
        let response = self
            .generated()
            .list_admin_cosmetic_nameplates()
            .await
            .map_err(|e| self.generated_error(e))?;
        self.generated_value(response.into_inner())
    }

    /// Uploads an instance banner; `image` is a data URI.
    pub async fn create_instance_nameplate(&self, name: &str, image: &str) -> ApiResult<Nameplate> {
        let body = generated_types::NameplateCreateRequest {
            name: name.to_owned(),
            image: image.to_owned().into(),
        };
        let response = self
            .generated()
            .create_admin_cosmetic_nameplate(&body)
            .await
            .map_err(|e| self.generated_error(e))?;
        self.generated_value(response.into_inner())
    }

    pub async fn rename_instance_nameplate(
        &self,
        nameplate_id: &str,
        name: &str,
    ) -> ApiResult<Nameplate> {
        let body = generated_types::NameplateUpdateRequest {
            name: name.to_owned(),
        };
        let response = self
            .generated()
            .update_admin_cosmetic_nameplate(&snowflake(nameplate_id), &body)
            .await
            .map_err(|e| self.generated_error(e))?;
        self.generated_value(response.into_inner())
    }

    pub async fn delete_instance_nameplate(&self, nameplate_id: &str) -> ApiResult<()> {
        self.generated()
            .delete_admin_cosmetic_nameplate(&snowflake(nameplate_id))
            .await
            .map_err(|e| self.generated_error(e))?;
        Ok(())
    }

    pub async fn list_cosmetic_fonts(&self) -> ApiResult<Vec<CosmeticFont>> {
        let response = self
            .generated()
            .list_admin_cosmetic_fonts()
            .await
            .map_err(|e| self.generated_error(e))?;
        self.generated_value(response.into_inner())
    }

    /// Uploads an instance font; `upload.file` is a data URI. The API runs the font validator.
    pub async fn create_cosmetic_font(
        &self,
        upload: CosmeticFontUpload,
    ) -> ApiResult<CosmeticFont> {
        let body = generated_types::CosmeticFontCreateRequest {
            display_name: upload.display_name,
            file: upload.file.into(),
            licence: Some(upload.licence),
            licence_url: Some(upload.licence_url),
            attribution: Some(upload.attribution),
        };
        let response = self
            .generated()
            .create_admin_cosmetic_font(&body)
            .await
            .map_err(|e| self.generated_error(e))?;
        self.generated_value(response.into_inner())
    }

    pub async fn update_cosmetic_font(
        &self,
        font_id: &str,
        update: CosmeticFontUpdate,
    ) -> ApiResult<CosmeticFont> {
        let body = generated_types::CosmeticFontUpdateRequest {
            display_name: update.display_name,
            licence: update.licence,
            licence_url: update.licence_url,
            attribution: update.attribution,
            available: update.available,
        };
        let response = self
            .generated()
            .update_admin_cosmetic_font(&snowflake(font_id), &body)
            .await
            .map_err(|e| self.generated_error(e))?;
        self.generated_value(response.into_inner())
    }

    pub async fn delete_cosmetic_font(&self, font_id: &str) -> ApiResult<()> {
        self.generated()
            .delete_admin_cosmetic_font(&snowflake(font_id))
            .await
            .map_err(|e| self.generated_error(e))?;
        Ok(())
    }

    pub async fn list_guild_nameplates(&self, guild_id: &str) -> ApiResult<Vec<Nameplate>> {
        let response = self
            .generated()
            .list_admin_guild_nameplates(&snowflake(guild_id))
            .await
            .map_err(|e| self.generated_error(e))?;
        self.generated_value(response.into_inner())
    }

    pub async fn delete_guild_nameplate(
        &self,
        guild_id: &str,
        nameplate_id: &str,
    ) -> ApiResult<()> {
        self.generated()
            .delete_admin_guild_nameplate(&snowflake(guild_id), &snowflake(nameplate_id))
            .await
            .map_err(|e| self.generated_error(e))?;
        Ok(())
    }
}
