// SPDX-License-Identifier: AGPL-3.0-or-later

//! The "Cosmetics" page (spec 5.8): instance name banners and name fonts.

use crate::{
    api::{
        client::{AdminApiClient, ApiError},
        types::{
            CosmeticFontUpdate, CosmeticFontUpload, FONT_MAX_BYTES, NAMEPLATE_IMAGE_TYPES,
            NAMEPLATE_UPLOAD_MAX_BYTES,
        },
    },
    config::AdminConfig,
    middleware::{
        auth::AuthContext,
        csrf,
        flash::{self, FlashData},
    },
    state::AppState,
    templates,
};
use axum::{
    Form, Router,
    extract::{DefaultBodyLimit, Multipart, Path, Request, State},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/cosmetics", get(cosmetics_page))
        .route("/cosmetics/nameplates", post(create_nameplate))
        .route(
            "/cosmetics/nameplates/{nameplate_id}",
            post(rename_nameplate),
        )
        .route(
            "/cosmetics/nameplates/{nameplate_id}/delete",
            post(delete_nameplate),
        )
        .route("/cosmetics/fonts", post(create_font))
        .route("/cosmetics/fonts/{font_id}", post(update_font))
        .route("/cosmetics/fonts/{font_id}/disable", post(disable_font))
        .route("/cosmetics/fonts/{font_id}/enable", post(enable_font))
        .route("/cosmetics/fonts/{font_id}/delete", post(delete_font))
        .layer(DefaultBodyLimit::max(
            NAMEPLATE_UPLOAD_MAX_BYTES + 64 * 1024,
        ))
}

fn back(config: &AdminConfig) -> String {
    format!("{}/cosmetics", config.base_path)
}

async fn cosmetics_page(
    State(state): State<AppState>,
    auth: axum::Extension<AuthContext>,
    request: Request,
) -> Response {
    let config = state.config();
    let csrf_token = csrf::get_csrf_token(&request);
    let client = AdminApiClient::new(state.http_client(), config, &auth.0.session);
    let (nameplates, fonts) = tokio::join!(
        client.list_instance_nameplates(),
        client.list_cosmetic_fonts()
    );
    if let Err(error) = &nameplates {
        tracing::warn!(%error, "admin API request failed: list instance banners");
    }
    if let Err(error) = &fonts {
        tracing::warn!(%error, "admin API request failed: list cosmetic fonts");
    }
    let markup = templates::pages::cosmetics::cosmetics_page(
        config,
        &auth.0,
        nameplates.as_deref().ok(),
        fonts.as_deref().ok(),
        &csrf_token,
    );
    Html(markup.into_string()).into_response()
}

/// A flash for a refused request. A refusal that names reasons (such as each `FONT_*` rule the
/// font broke) lists every one with its message and code.
fn failure(action: &str, error: &ApiError) -> FlashData {
    tracing::warn!(%error, "admin API request failed: {action}");
    let refusals = error.field_refusals();
    let detail = if refusals.is_empty() {
        error
            .validation_message()
            .or_else(|| error.detail_message())
    } else {
        Some(
            refusals
                .iter()
                .map(|(code, message)| match code {
                    Some(code) => format!("{message} ({code})"),
                    None => message.clone(),
                })
                .collect::<Vec<_>>()
                .join(" "),
        )
    };
    match detail {
        Some(message) => FlashData::error(format!("Failed to {action}: {message}")),
        None => FlashData::error(format!("Failed to {action}")),
    }
}

fn done(config: &AdminConfig, result: Result<FlashData, (&str, ApiError)>) -> Response {
    let flash = match result {
        Ok(flash) => flash,
        Err((action, error)) => failure(action, &error),
    };
    flash::redirect_with_flash(&back(config), flash, config.secure_cookies())
}

/// `data:{content_type};base64,{bytes}`, the form the API takes images and fonts in.
pub(crate) fn data_uri(content_type: &str, bytes: &[u8]) -> String {
    format!("data:{content_type};base64,{}", STANDARD.encode(bytes))
}

/// The font's media type from its first bytes; the API checks the file itself.
pub(crate) fn font_content_type(bytes: &[u8]) -> &'static str {
    match bytes.get(..4) {
        Some([0x00, 0x01, 0x00, 0x00] | b"true") => "font/ttf",
        Some(b"OTTO") => "font/otf",
        _ => "application/octet-stream",
    }
}

struct Upload {
    fields: Vec<(String, String)>,
    file: Option<(String, Vec<u8>)>,
}

impl Upload {
    fn field(&self, name: &str) -> String {
        self.fields
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.trim().to_owned())
            .unwrap_or_default()
    }
}

async fn read_upload(
    mut multipart: Multipart,
    file_field: &str,
    too_large: &'static str,
) -> Result<Upload, &'static str> {
    let mut upload = Upload {
        fields: Vec::new(),
        file: None,
    };
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|_| "Invalid form data")?
    {
        let name = field.name().unwrap_or_default().to_owned();
        if name == file_field {
            let content_type = field.content_type().unwrap_or_default().to_owned();
            let bytes = field.bytes().await.map_err(|_| too_large)?;
            if !bytes.is_empty() {
                upload.file = Some((content_type, bytes.to_vec()));
            }
            continue;
        }
        let value = field.text().await.map_err(|_| "Invalid form data")?;
        upload.fields.push((name, value));
    }
    Ok(upload)
}

fn valid_name(name: &str) -> bool {
    (2..=crate::api::types::NAMEPLATE_NAME_MAX).contains(&name.chars().count())
}

async fn create_nameplate(
    State(state): State<AppState>,
    auth: axum::Extension<AuthContext>,
    multipart: Multipart,
) -> Response {
    let config = state.config();
    let upload = match read_upload(multipart, "image", "The image must be at most 8 MB").await {
        Ok(upload) => upload,
        Err(message) => return flash::redirect_error(config, &back(config), message),
    };
    let name = upload.field("name");
    if !valid_name(&name) {
        return flash::redirect_error(
            config,
            &back(config),
            "Enter a banner name of 2 to 32 characters",
        );
    }
    let Some((content_type, bytes)) = upload.file else {
        return flash::redirect_error(config, &back(config), "Choose an image to upload");
    };
    if !NAMEPLATE_IMAGE_TYPES.contains(&content_type.as_str()) {
        return flash::redirect_error(
            config,
            &back(config),
            "Choose a PNG, JPEG, WebP, GIF or still APNG image",
        );
    }
    if bytes.len() > NAMEPLATE_UPLOAD_MAX_BYTES {
        return flash::redirect_error(config, &back(config), "The image must be at most 8 MB");
    }
    let client = AdminApiClient::new(state.http_client(), config, &auth.0.session);
    let result = client
        .create_instance_nameplate(&name, &data_uri(&content_type, &bytes))
        .await
        .map(|_| FlashData::success("Banner uploaded"))
        .map_err(|error| ("upload the banner", error));
    done(config, result)
}

#[derive(Debug, Deserialize)]
struct NameForm {
    #[serde(default)]
    name: String,
}

async fn rename_nameplate(
    State(state): State<AppState>,
    auth: axum::Extension<AuthContext>,
    Path(nameplate_id): Path<String>,
    Form(form): Form<NameForm>,
) -> Response {
    let config = state.config();
    let name = form.name.trim();
    if !valid_name(name) {
        return flash::redirect_error(
            config,
            &back(config),
            "Enter a banner name of 2 to 32 characters",
        );
    }
    let client = AdminApiClient::new(state.http_client(), config, &auth.0.session);
    let result = client
        .rename_instance_nameplate(&nameplate_id, name)
        .await
        .map(|_| FlashData::success("Banner renamed"))
        .map_err(|error| ("rename the banner", error));
    done(config, result)
}

async fn delete_nameplate(
    State(state): State<AppState>,
    auth: axum::Extension<AuthContext>,
    Path(nameplate_id): Path<String>,
) -> Response {
    let config = state.config();
    let client = AdminApiClient::new(state.http_client(), config, &auth.0.session);
    let result = client
        .delete_instance_nameplate(&nameplate_id)
        .await
        .map(|()| FlashData::success("Banner deleted. Members wearing it are being cleared."))
        .map_err(|error| ("delete the banner", error));
    done(config, result)
}

const FONT_FIELDS_MISSING: &str =
    "Enter the name, the licence, the licence URL and the attribution";

async fn create_font(
    State(state): State<AppState>,
    auth: axum::Extension<AuthContext>,
    multipart: Multipart,
) -> Response {
    let config = state.config();
    let upload = match read_upload(multipart, "file", "Fonts can be at most 1 MiB.").await {
        Ok(upload) => upload,
        Err(message) => return flash::redirect_error(config, &back(config), message),
    };
    let fields = [
        upload.field("display_name"),
        upload.field("licence"),
        upload.field("licence_url"),
        upload.field("attribution"),
    ];
    if fields.iter().any(String::is_empty) {
        return flash::redirect_error(config, &back(config), FONT_FIELDS_MISSING);
    }
    let Some((_, bytes)) = upload.file else {
        return flash::redirect_error(config, &back(config), "Choose a font file to upload");
    };
    if bytes.len() > FONT_MAX_BYTES {
        return flash::redirect_error(
            config,
            &back(config),
            "Failed to upload the font: Fonts can be at most 1 MiB. (FONT_TOO_LARGE)",
        );
    }
    let [display_name, licence, licence_url, attribution] = fields;
    let client = AdminApiClient::new(state.http_client(), config, &auth.0.session);
    let result = client
        .create_cosmetic_font(CosmeticFontUpload {
            display_name,
            file: data_uri(font_content_type(&bytes), &bytes),
            licence,
            licence_url,
            attribution,
        })
        .await
        .map(|_| FlashData::success("Font uploaded"))
        .map_err(|error| ("upload the font", error));
    done(config, result)
}

#[derive(Debug, Deserialize)]
struct FontMetadataForm {
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    licence: String,
    #[serde(default)]
    licence_url: String,
    #[serde(default)]
    attribution: String,
}

async fn update_font(
    State(state): State<AppState>,
    auth: axum::Extension<AuthContext>,
    Path(font_id): Path<String>,
    Form(form): Form<FontMetadataForm>,
) -> Response {
    let config = state.config();
    let fields = [
        form.display_name.trim().to_owned(),
        form.licence.trim().to_owned(),
        form.licence_url.trim().to_owned(),
        form.attribution.trim().to_owned(),
    ];
    if fields.iter().any(String::is_empty) {
        return flash::redirect_error(config, &back(config), FONT_FIELDS_MISSING);
    }
    let [display_name, licence, licence_url, attribution] = fields;
    let client = AdminApiClient::new(state.http_client(), config, &auth.0.session);
    let result = client
        .update_cosmetic_font(
            &font_id,
            CosmeticFontUpdate {
                display_name: Some(display_name),
                licence: Some(licence),
                licence_url: Some(licence_url),
                attribution: Some(attribution),
                available: None,
            },
        )
        .await
        .map(|_| FlashData::success("Font details saved"))
        .map_err(|error| ("save the font", error));
    done(config, result)
}

async fn set_font_available(
    state: &AppState,
    auth: &AuthContext,
    font_id: &str,
    available: bool,
) -> Response {
    let config = state.config();
    let client = AdminApiClient::new(state.http_client(), config, &auth.session);
    let result = client
        .update_cosmetic_font(
            font_id,
            CosmeticFontUpdate {
                available: Some(available),
                ..CosmeticFontUpdate::default()
            },
        )
        .await
        .map(|_| {
            FlashData::success(if available {
                "Font enabled"
            } else {
                "Font disabled. Other API processes follow within 10 seconds."
            })
        })
        .map_err(|error| {
            (
                if available {
                    "enable the font"
                } else {
                    "disable the font"
                },
                error,
            )
        });
    done(config, result)
}

async fn disable_font(
    State(state): State<AppState>,
    auth: axum::Extension<AuthContext>,
    Path(font_id): Path<String>,
) -> Response {
    set_font_available(&state, &auth.0, &font_id, false).await
}

async fn enable_font(
    State(state): State<AppState>,
    auth: axum::Extension<AuthContext>,
    Path(font_id): Path<String>,
) -> Response {
    set_font_available(&state, &auth.0, &font_id, true).await
}

async fn delete_font(
    State(state): State<AppState>,
    auth: axum::Extension<AuthContext>,
    Path(font_id): Path<String>,
) -> Response {
    let config = state.config();
    let client = AdminApiClient::new(state.http_client(), config, &auth.0.session);
    let result = client
        .delete_cosmetic_font(&font_id)
        .await
        .map(|()| {
            FlashData::success(
                "Font deleted. Members wearing it are being cleared; other API processes follow within 10 seconds.",
            )
        })
        .map_err(|error| ("delete the font", error));
    done(config, result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{acl, templates::pages::cosmetics::tests::auth};
    use axum::{Json, extract::Request as AxumRequest};
    use fluxer_common::config::EnvMap;
    use std::sync::{Arc, Mutex};

    type Seen = Arc<Mutex<Vec<(String, String, String)>>>;

    /// A stand-in for the API on a loopback port: it records each request and answers like the
    /// admin cosmetics routes.
    async fn stub_api(seen: Seen) -> String {
        async fn record(State(seen): State<Seen>, request: AxumRequest) -> Response {
            let method = request.method().to_string();
            let path = request.uri().path().to_owned();
            let body = axum::body::to_bytes(request.into_body(), 16 * 1024 * 1024)
                .await
                .unwrap();
            let body = String::from_utf8_lossy(&body).into_owned();
            let refuse_font = path == "/admin/cosmetics/fonts" && body.contains("cmVmdXNl");
            seen.lock()
                .unwrap()
                .push((method.clone(), path.clone(), body));
            if refuse_font {
                return (
                    axum::http::StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "code": "INVALID_FORM_BODY", "message": "Input Validation Error",
                        "errors": [{"path": "file", "code": "FONT_MISSING_POSTSCRIPT_NAME",
                            "message": "Fonts must have a PostScript name (name ID 6) in a Unicode or Macintosh Roman encoding."}]
                    })),
                )
                    .into_response();
            }
            match (method.as_str(), path.as_str()) {
                ("POST", "/admin/cosmetics/nameplates") => Json(serde_json::json!({
                    "id": "1420000000000000009", "guild_id": null, "name": "New",
                    "asset": "1f2e3d4c", "animated": false
                }))
                .into_response(),
                ("POST", "/admin/cosmetics/fonts") => Json(serde_json::json!({
                    "id": "1430000000000000009", "display_name": "Lexend", "family": "Lexend Deca",
                    "asset": "9a8b7c6d", "format": "ttf", "licence": "OFL-1.1",
                    "licence_url": "https://openfontlicense.org", "attribution": "The Lexend Project",
                    "available": true
                }))
                .into_response(),
                ("GET", _) => Json(serde_json::json!([])).into_response(),
                _ => axum::http::StatusCode::NO_CONTENT.into_response(),
            }
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = Router::new().fallback(record).with_state(seen);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{address}")
    }

    /// The cosmetics routes on a loopback port, signed in with `acls`, calling `api`.
    async fn admin(api: &str, acls: &[&str]) -> String {
        let config = AdminConfig::from_env(&EnvMap::from_pairs([
            ("FLUXER_ADMIN_SECRET_KEY_BASE", "secret"),
            ("FLUXER_DOMAIN", "chat.example.test"),
            ("FLUXER_API_ENDPOINT", api),
            ("FLUXER_MEDIA_ENDPOINT", "https://media.example.test"),
            ("FLUXER_STORAGE_BACKEND", "filesystem"),
        ]))
        .unwrap();
        let state = AppState::try_new(config).unwrap();
        let app = router()
            .layer(axum::Extension(auth(acls)))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{address}")
    }

    const BOUNDARY: &str = "cosmetics-test-boundary";

    fn multipart(fields: &[(&str, &str)], file: (&str, &str, &[u8])) -> Vec<u8> {
        let mut body = Vec::new();
        for (name, value) in fields {
            body.extend_from_slice(
                format!(
                    "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
                )
                .as_bytes(),
            );
        }
        let (name, content_type, bytes) = file;
        body.extend_from_slice(
            format!(
                "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"upload\"\r\nContent-Type: {content_type}\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{BOUNDARY}--\r\n").as_bytes());
        body
    }

    fn http() -> reqwest::Client {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
    }

    async fn post_multipart(url: &str, body: Vec<u8>) -> reqwest::Response {
        http()
            .post(url)
            .header(
                "content-type",
                format!("multipart/form-data; boundary={BOUNDARY}"),
            )
            .body(body)
            .send()
            .await
            .unwrap()
    }

    fn flash_of(response: &reqwest::Response) -> String {
        let cookie = response
            .headers()
            .get_all("set-cookie")
            .iter()
            .filter_map(|value| value.to_str().ok())
            .find(|value| value.starts_with("flash"))
            .unwrap_or_default()
            .to_owned();
        let value = cookie
            .split(';')
            .next()
            .and_then(|pair| pair.split_once('='))
            .map(|(_, value)| value.to_owned())
            .unwrap_or_default();
        crate::middleware::flash::parse_flash(&value)
            .map(|flash| flash.message)
            .unwrap_or_default()
    }

    #[tokio::test]
    async fn upload_forms_post_data_uris() {
        let seen: Seen = Arc::default();
        let api = stub_api(seen.clone()).await;
        let admin = admin(&api, &[acl::COSMETICS_LIST, acl::COSMETICS_CREATE]).await;

        let png = b"\x89PNG\r\n\x1a\nfake";
        let response = post_multipart(
            &format!("{admin}/cosmetics/nameplates"),
            multipart(&[("name", "Sunset")], ("image", "image/png", png)),
        )
        .await;
        assert_eq!(response.status(), 303);
        assert_eq!(response.headers()["location"], "/cosmetics");

        let ttf = b"\x00\x01\x00\x00font bytes";
        let response = post_multipart(
            &format!("{admin}/cosmetics/fonts"),
            multipart(
                &[
                    ("display_name", "Lexend"),
                    ("licence", "OFL-1.1"),
                    ("licence_url", "https://openfontlicense.org"),
                    ("attribution", "The Lexend Project"),
                ],
                ("file", "application/x-font-ttf", ttf),
            ),
        )
        .await;
        assert_eq!(response.status(), 303);

        let seen = seen.lock().unwrap();
        let (_, _, banner) = seen
            .iter()
            .find(|(method, path, _)| method == "POST" && path == "/admin/cosmetics/nameplates")
            .expect("the banner reached the API");
        let banner: serde_json::Value = serde_json::from_str(banner).unwrap();
        assert_eq!(banner["name"], "Sunset");
        assert_eq!(
            banner["image"],
            format!("data:image/png;base64,{}", STANDARD.encode(png))
        );
        let (_, _, font) = seen
            .iter()
            .find(|(method, path, _)| method == "POST" && path == "/admin/cosmetics/fonts")
            .expect("the font reached the API");
        let font: serde_json::Value = serde_json::from_str(font).unwrap();
        assert_eq!(
            font["file"],
            format!("data:font/ttf;base64,{}", STANDARD.encode(ttf))
        );
        assert_eq!(font["display_name"], "Lexend");
        assert_eq!(font["licence"], "OFL-1.1");
        assert_eq!(font["licence_url"], "https://openfontlicense.org");
        assert_eq!(font["attribution"], "The Lexend Project");
    }

    #[tokio::test]
    async fn a_refused_font_shows_each_reason_with_its_message() {
        let seen: Seen = Arc::default();
        let api = stub_api(seen.clone()).await;
        let admin = admin(&api, &[acl::COSMETICS_LIST, acl::COSMETICS_CREATE]).await;
        let response = post_multipart(
            &format!("{admin}/cosmetics/fonts"),
            multipart(
                &[
                    ("display_name", "Broken"),
                    ("licence", "OFL-1.1"),
                    ("licence_url", "https://openfontlicense.org"),
                    ("attribution", "Someone"),
                ],
                ("file", "font/otf", b"refuse"),
            ),
        )
        .await;
        let flash = flash_of(&response);
        assert!(
            flash.contains("Fonts must have a PostScript name (name ID 6)"),
            "{flash}"
        );
        assert!(flash.contains("(FONT_MISSING_POSTSCRIPT_NAME)"), "{flash}");
    }

    #[tokio::test]
    async fn a_banner_in_a_refused_format_never_reaches_the_api() {
        let seen: Seen = Arc::default();
        let api = stub_api(seen.clone()).await;
        let admin = admin(&api, &[acl::COSMETICS_CREATE]).await;
        let response = post_multipart(
            &format!("{admin}/cosmetics/nameplates"),
            multipart(&[("name", "Vector")], ("image", "image/svg+xml", b"<svg/>")),
        )
        .await;
        assert_eq!(response.status(), 303);
        assert!(seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn cosmetics_page_csp_allows_fonts_only_from_the_media_host() {
        let seen: Seen = Arc::default();
        let api = stub_api(seen.clone()).await;
        let admin = admin(&api, &[acl::COSMETICS_LIST]).await;
        let response = http()
            .get(format!("{admin}/cosmetics"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let csp =
            super::super::build_admin_csp(&crate::templates::pages::cosmetics::tests::config());
        let font_src = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("font-src"))
            .unwrap();
        assert_eq!(font_src, "font-src 'self' https://media.example.test");
        assert!(csp.contains("default-src 'self'"));
        let paths: Vec<String> = seen
            .lock()
            .unwrap()
            .iter()
            .map(|(_, path, _)| path.clone())
            .collect();
        assert!(paths.contains(&"/admin/cosmetics/nameplates".to_owned()));
        assert!(paths.contains(&"/admin/cosmetics/fonts".to_owned()));
    }

    #[test]
    fn font_media_type_comes_from_the_file() {
        assert_eq!(font_content_type(b"\x00\x01\x00\x00rest"), "font/ttf");
        assert_eq!(font_content_type(b"OTTOrest"), "font/otf");
        assert_eq!(font_content_type(b"wOFF"), "application/octet-stream");
        assert_eq!(font_content_type(b""), "application/octet-stream");
    }
}
