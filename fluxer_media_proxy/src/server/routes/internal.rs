// SPDX-License-Identifier: AGPL-3.0-or-later

use crate::{
    byte_budget::BudgetedBytes,
    constants,
    image_quality::ImageQuality,
    image_transform::ResizeMode,
    media_process, mime,
    output_format::OutputFormat,
    server::{
        format_policy::is_svg_content_type,
        media_operations::{
            IngestedMedia, MediaFailure, MediaInput, MediaInputLimit, MetadataOutput,
            STORED_SNIFF_PREFIX_BYTES, StrippedMedia, ingest_media, load_media_input,
            probe_audio_duration, read_sniff_prefix, resolve_metadata, strip_media,
            transcode_audio_opus,
        },
        response::{
            GeneratedMediaResponse,
            error::{
                canonical_reason_str, json_response, storage_error_response, text, text_with_source,
            },
            generated_media_response,
        },
        state::AppState,
        transform::execution::{
            VideoTransformOptions, run_transform, run_video_transform, transform_error_is_timeout,
        },
    },
};
use axum::{
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderMap, Method, Request, StatusCode, header},
    response::Response,
};
use base64::{Engine as _, engine::general_purpose};
use bytes::Bytes;
use serde::Deserialize;
use std::sync::Arc;

const MEDIA_WIDTH_HEADER: &str = "x-fluxer-media-width";
const MEDIA_HEIGHT_HEADER: &str = "x-fluxer-media-height";
const INGEST_METADATA_HEADER: &str = "x-fluxer-ingest-metadata";
const INGEST_STRIPPED_HEADER: &str = "x-fluxer-ingest-stripped";
const AUDIO_CHANNELS_HEADER: &str = "x-fluxer-audio-channels";
const AUDIO_DURATION_HEADER: &str = "x-fluxer-audio-duration-seconds";

#[derive(Debug, Deserialize)]
struct MetadataRequest {
    version: Option<i64>,
    #[serde(rename = "type")]
    typ: String,
    nsfw: String,
    base64: Option<String>,
    upload_filename: Option<String>,
    filename: Option<String>,
    bucket: Option<String>,
    key: Option<String>,
    url: Option<String>,
    with_base64: Option<bool>,
    /// External only: `false` fails the fetch on the origin's first 3xx. Absent means follow.
    follow_redirects: Option<bool>,
}

impl MetadataRequest {
    fn into_media_input(self) -> Result<MediaInput, MediaFailure> {
        match self.typ.as_str() {
            "base64" => Ok(MediaInput::Base64 {
                data: self.base64.ok_or(MediaFailure::MediaInputMissingField)?,
                filename: self.filename,
            }),
            "upload" => Ok(MediaInput::Upload {
                upload_filename: self
                    .upload_filename
                    .ok_or(MediaFailure::MediaInputMissingField)?,
                filename: self.filename,
            }),
            "s3" => Ok(MediaInput::Storage {
                bucket: self.bucket.ok_or(MediaFailure::MediaInputMissingField)?,
                key: self.key.ok_or(MediaFailure::MediaInputMissingField)?,
                filename: self.filename,
            }),
            "external" => Ok(MediaInput::External {
                url: self.url.ok_or(MediaFailure::MediaInputMissingField)?,
                filename: self.filename,
                follow_redirects: self.follow_redirects.unwrap_or(true),
            }),
            _ => Err(MediaFailure::MediaInputUnsupportedType),
        }
    }
}

#[derive(Debug, Deserialize)]
struct FramesRequest {
    version: Option<i64>,
    #[serde(rename = "type")]
    typ: String,
    base64: Option<String>,
    upload_filename: Option<String>,
    filename: Option<String>,
    bucket: Option<String>,
    key: Option<String>,
    url: Option<String>,
}

impl FramesRequest {
    fn into_metadata_request(self) -> MetadataRequest {
        MetadataRequest {
            version: self.version,
            typ: self.typ,
            nsfw: "allow".to_owned(),
            base64: self.base64,
            upload_filename: self.upload_filename,
            filename: self.filename,
            bucket: self.bucket,
            key: self.key,
            url: self.url,
            with_base64: None,
            follow_redirects: None,
        }
    }
}

#[derive(Debug, Deserialize)]
struct MediaSourceRequest {
    #[serde(rename = "type")]
    typ: String,
    base64: Option<String>,
    upload_filename: Option<String>,
    filename: Option<String>,
    bucket: Option<String>,
    key: Option<String>,
    content_type: Option<String>,
}

impl MediaSourceRequest {
    fn into_parts(self) -> (MetadataRequest, Option<String>) {
        let request = MetadataRequest {
            version: None,
            typ: self.typ,
            nsfw: "allow".to_owned(),
            base64: self.base64,
            upload_filename: self.upload_filename,
            filename: self.filename,
            bucket: self.bucket,
            key: self.key,
            url: None,
            with_base64: None,
            follow_redirects: None,
        };
        (request, self.content_type)
    }
}

#[derive(Debug, Deserialize)]
struct UploadFileRequest {
    upload_filename: String,
}

pub(in crate::server) async fn metadata_handler(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    if !check_internal_auth(&headers, app.cfg.secret_key.expose()) {
        return text(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    let body = match read_limited_body(request).await {
        Ok(body) => body,
        Err(status) => return text(status, canonical_reason_str(status)),
    };
    let req: MetadataRequest = match serde_json::from_slice::<MetadataRequest>(&body) {
        Ok(req) if req.version == Some(2) => req,
        _ => return text(StatusCode::BAD_REQUEST, "Bad Request"),
    };
    let scan_nsfw = match req.nsfw.as_str() {
        "block" | "flag" => true,
        "allow" => false,
        _ => return text(StatusCode::BAD_REQUEST, "Bad Request"),
    };
    let include_data = req.with_base64.unwrap_or(false);
    let input = match req.into_media_input() {
        Ok(input) => input,
        Err(failure) => return failure.into_response(),
    };
    let MetadataOutput { mut metadata, data } =
        match resolve_metadata(&app, input, scan_nsfw, include_data).await {
            Ok(output) => output,
            Err(failure) => return failure.into_response(),
        };
    if let Some(data) = data {
        metadata["base64"] = serde_json::Value::String(general_purpose::STANDARD.encode(&data));
    }
    json_response(StatusCode::OK, metadata.to_string())
}

pub(in crate::server) async fn ingest_handler(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    if !check_internal_auth(&headers, app.cfg.secret_key.expose()) {
        return text(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    let body = match read_limited_body(request).await {
        Ok(body) => body,
        Err(status) => return text(status, canonical_reason_str(status)),
    };
    let req: MetadataRequest = match serde_json::from_slice::<MetadataRequest>(&body) {
        Ok(req) if req.version == Some(2) && matches!(req.typ.as_str(), "upload" | "s3") => req,
        _ => return text(StatusCode::BAD_REQUEST, "Bad Request"),
    };
    let scan_nsfw = match req.nsfw.as_str() {
        "block" | "flag" => true,
        "allow" => false,
        _ => return text(StatusCode::BAD_REQUEST, "Bad Request"),
    };
    let input = match req.into_media_input() {
        Ok(input) => input,
        Err(failure) => return failure.into_response(),
    };
    let IngestedMedia {
        metadata,
        stored,
        stripped,
    } = match ingest_media(&app, input, scan_nsfw).await {
        Ok(ingested) => ingested,
        Err(failure) => return failure.into_response(),
    };
    let encoded_metadata = general_purpose::STANDARD.encode(metadata.to_string());
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_LENGTH, stored.data.len())
        .header(INGEST_METADATA_HEADER, encoded_metadata)
        .header(INGEST_STRIPPED_HEADER, if stripped { "1" } else { "0" });
    if !stored.content_type.is_empty() {
        builder = builder.header(header::CONTENT_TYPE, stored.content_type);
    }
    if let Some((width, height)) = stored.dimensions {
        builder = builder
            .header(MEDIA_WIDTH_HEADER, width)
            .header(MEDIA_HEIGHT_HEADER, height);
    }
    builder
        .body(Body::from(stored.data))
        .unwrap_or_else(|_| text(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"))
}

pub(in crate::server) async fn thumbnail_handler(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    if !check_internal_auth(&headers, app.cfg.secret_key.expose()) {
        return text(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    let body = match read_limited_body(request).await {
        Ok(body) => body,
        Err(status) => return text(status, canonical_reason_str(status)),
    };
    let req: UploadFileRequest = match serde_json::from_slice(&body) {
        Ok(req) => req,
        Err(_) => return text(StatusCode::BAD_REQUEST, "Bad Request"),
    };
    let object = match app
        .store
        .read_object(&app.cfg.storage.bucket_uploads, &req.upload_filename)
        .await
    {
        Ok(object) => object,
        Err(err) => return storage_error_response(&req.upload_filename, err),
    };
    let media = if mime::category(&object.content_type) == Some(mime::Category::Video) {
        let options = VideoTransformOptions {
            format: OutputFormat::WebP,
            width: None,
            height: None,
            quality: ImageQuality::Auto,
            deadline_ms: app.media.transforms().transform_deadline_ms(),
        };
        match run_video_transform(app.media.transforms(), object.data.clone(), options).await {
            Ok(media) => media,
            Err(err) if transform_error_is_timeout(&err) => {
                return text_with_source(
                    StatusCode::GATEWAY_TIMEOUT,
                    "Gateway Timeout",
                    "video_thumbnail_timeout",
                    err,
                );
            }
            Err(err) => {
                return text_with_source(
                    StatusCode::BAD_REQUEST,
                    "Bad Request",
                    "video_thumbnail_failed",
                    err,
                );
            }
        }
    } else {
        let options = media_process::ImageOptions {
            width: Some(512),
            height: Some(512),
            format: OutputFormat::WebP,
            resize_mode: ResizeMode::Fit,
            deadline_ms: app.media.transforms().transform_deadline_ms(),
            ..Default::default()
        };
        match run_transform(app.media.transforms(), object.data.clone(), options).await {
            Ok(media) => media,
            Err(err) if transform_error_is_timeout(&err) => {
                return text_with_source(
                    StatusCode::GATEWAY_TIMEOUT,
                    "Gateway Timeout",
                    "image_thumbnail_timeout",
                    err,
                );
            }
            Err(err) => {
                return text_with_source(
                    StatusCode::BAD_REQUEST,
                    "Bad Request",
                    "image_thumbnail_failed",
                    err,
                );
            }
        }
    };
    generated_media_response(GeneratedMediaResponse {
        method: Method::GET,
        data: BudgetedBytes::from(Bytes::from(media.bytes)),
        content_type: media.content_type,
        disposition: None,
    })
}

pub(in crate::server) async fn frames_handler(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    if !check_internal_auth(&headers, app.cfg.secret_key.expose()) {
        return text(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    let body = match read_limited_body(request).await {
        Ok(body) => body,
        Err(status) => return text(status, canonical_reason_str(status)),
    };
    let req: FramesRequest = match serde_json::from_slice::<FramesRequest>(&body) {
        Ok(req) if req.version.is_none_or(|version| version == 2) => req,
        _ => return text(StatusCode::BAD_REQUEST, "Bad Request"),
    };
    let input = match req.into_metadata_request().into_media_input() {
        Ok(input) => input,
        Err(failure) => return failure.into_response(),
    };
    let input = match load_media_input(&app, input, MediaInputLimit::INTERNAL_REQUEST).await {
        Ok(input) => input,
        Err(failure) => return failure.into_response(),
    };
    let options = VideoTransformOptions {
        format: OutputFormat::JPEG,
        width: None,
        height: None,
        quality: ImageQuality::Auto,
        deadline_ms: app.media.transforms().transform_deadline_ms(),
    };
    match run_video_transform(app.media.transforms(), input.data, options).await {
        Ok(frame) => {
            let encoded = general_purpose::STANDARD.encode(frame.bytes);
            json_response(
                StatusCode::OK,
                format!(
                    "{{\"frames\":[{{\"timestamp\":0,\"mime_type\":\"image/jpeg\",\"base64\":\"{encoded}\"}}]}}"
                ),
            )
        }
        Err(_) => json_response(StatusCode::OK, "{\"frames\":[]}".to_owned()),
    }
}

pub(in crate::server) async fn sniff_handler(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    if !check_internal_auth(&headers, app.cfg.secret_key.expose()) {
        return text(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    let body = match read_limited_body(request).await {
        Ok(body) => body,
        Err(status) => return text(status, canonical_reason_str(status)),
    };
    let req: UploadFileRequest = match serde_json::from_slice(&body) {
        Ok(req) => req,
        Err(_) => return text(StatusCode::BAD_REQUEST, "Bad Request"),
    };
    let range = format!("bytes=0-{}", STORED_SNIFF_PREFIX_BYTES - 1);
    let object = match app
        .store
        .stream_object(
            &app.cfg.storage.bucket_uploads,
            &req.upload_filename,
            Some(&range),
        )
        .await
    {
        Ok(object) => object,
        Err(err) => return storage_error_response(&req.upload_filename, err),
    };
    let prefix = match read_sniff_prefix(object.body).await {
        Ok(prefix) => prefix,
        Err(err) => {
            return text_with_source(
                StatusCode::BAD_GATEWAY,
                "Bad Gateway",
                "sniff_read_failed",
                err,
            );
        }
    };
    let sniffed = mime::sniff(&prefix).mime;
    let content_type = (mime::is_supported_media_mime(sniffed) && !is_svg_content_type(sniffed))
        .then_some(sniffed);
    json_response(
        StatusCode::OK,
        serde_json::json!({ "content_type": content_type }).to_string(),
    )
}

async fn read_media_source(
    app: &AppState,
    headers: &HeaderMap,
    request: Request<Body>,
) -> Result<(MediaInput, Option<String>), Box<Response>> {
    if !check_internal_auth(headers, app.cfg.secret_key.expose()) {
        return Err(Box::new(text(StatusCode::UNAUTHORIZED, "Unauthorized")));
    }
    let body = read_limited_body(request)
        .await
        .map_err(|status| Box::new(text(status, canonical_reason_str(status))))?;
    let req: MediaSourceRequest = serde_json::from_slice(&body)
        .map_err(|_| Box::new(text(StatusCode::BAD_REQUEST, "Bad Request")))?;
    let (request, content_type) = req.into_parts();
    let input = request
        .into_media_input()
        .map_err(|failure| Box::new(failure.into_response()))?;
    Ok((input, content_type))
}

pub(in crate::server) async fn strip_handler(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    let (input, content_type) = match read_media_source(&app, &headers, request).await {
        Ok(source) => source,
        Err(response) => return *response,
    };
    let StrippedMedia {
        data,
        content_type,
        dimensions,
    } = match strip_media(&app, input, content_type).await {
        Ok(stripped) => stripped,
        Err(failure) => return failure.into_response(),
    };
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, data.len());
    if let Some((width, height)) = dimensions {
        builder = builder
            .header(MEDIA_WIDTH_HEADER, width)
            .header(MEDIA_HEIGHT_HEADER, height);
    }
    builder
        .body(Body::from(data))
        .unwrap_or_else(|_| text(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"))
}

pub(in crate::server) async fn audio_duration_handler(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    let (input, _) = match read_media_source(&app, &headers, request).await {
        Ok(source) => source,
        Err(response) => return *response,
    };
    match probe_audio_duration(&app, input).await {
        Ok(duration) => json_response(
            StatusCode::OK,
            serde_json::json!({ "duration_seconds": duration }).to_string(),
        ),
        Err(failure) => failure.into_response(),
    }
}

/// Re-encode the first audio stream of the source as Ogg Opus (48 kHz, mono or stereo as the
/// source). The body is the Ogg file; the channel count and encoded duration ride in headers.
pub(in crate::server) async fn transcode_audio_handler(
    State(app): State<Arc<AppState>>,
    headers: HeaderMap,
    request: Request<Body>,
) -> Response {
    let (input, _) = match read_media_source(&app, &headers, request).await {
        Ok(source) => source,
        Err(response) => return *response,
    };
    let audio = match transcode_audio_opus(&app, input).await {
        Ok(audio) => audio,
        Err(failure) => return failure.into_response(),
    };
    let data = audio.bytes.into_bytes();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, media_process::OPUS_CONTENT_TYPE)
        .header(header::CONTENT_LENGTH, data.len())
        .header(AUDIO_CHANNELS_HEADER, audio.channels)
        .header(
            AUDIO_DURATION_HEADER,
            format!("{:.3}", audio.duration_seconds),
        )
        .body(Body::from(data))
        .unwrap_or_else(|_| text(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"))
}

fn check_internal_auth(headers: &HeaderMap, secret: &str) -> bool {
    let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let expected = format!("Bearer {secret}");
    if auth.len() != expected.len() {
        return false;
    }
    auth.bytes()
        .zip(expected.bytes())
        .fold(0u8, |diff, (a, b)| diff | (a ^ b))
        == 0
}

async fn read_limited_body(request: Request<Body>) -> Result<Bytes, StatusCode> {
    to_bytes(
        request.into_body(),
        constants::MAX_INTERNAL_REQUEST_BODY_BYTES + 1,
    )
    .await
    .map_err(|_| StatusCode::BAD_REQUEST)
    .and_then(|body| {
        if body.len() > constants::MAX_INTERNAL_REQUEST_BODY_BYTES {
            Err(StatusCode::PAYLOAD_TOO_LARGE)
        } else {
            Ok(body)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use axum::http::HeaderValue;
    use http_body_util::BodyExt as _;
    use std::path::Path;

    fn local_storage_config(storage_root: &Path) -> Config {
        Config::load_from_iter([
            (
                "FLUXER_MEDIA_PROXY_SECRET_KEY".to_owned(),
                "secret".to_owned(),
            ),
            (
                "FLUXER_MEDIA_PROXY_STORAGE_ROOT".to_owned(),
                storage_root.display().to_string(),
            ),
        ])
        .expect("test config")
    }

    fn local_storage_app() -> (tempfile::TempDir, Arc<AppState>) {
        let tmp = tempfile::tempdir().expect("temp storage root");
        let storage_root = tmp.path().canonicalize().expect("canonical storage root");
        let app = Arc::new(AppState::for_tests(local_storage_config(&storage_root)));
        (tmp, app)
    }

    async fn store_upload(app: &AppState, key: &str, data: &[u8], content_type: &str) {
        app.store
            .write_object(&app.cfg.storage.bucket_uploads, key, data, content_type)
            .await
            .expect("stored upload");
    }

    fn mpeg_ts_segment() -> Vec<u8> {
        let mut segment = vec![0u8; 564];
        for offset in [0, 188, 376] {
            segment[offset] = 0x47;
        }
        segment
    }

    fn json_request(body: String) -> Request<Body> {
        Request::builder()
            .method(Method::POST)
            .body(Body::from(body))
            .expect("json request")
    }

    async fn response_body(response: Response) -> String {
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collected body")
            .to_bytes();
        String::from_utf8(bytes.to_vec()).expect("utf8 body")
    }

    // Fork (game icons tests): upstream dropped this helper with its own auth test.
    fn authorized_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer secret"),
        );
        headers
    }

    // A 1x1 PNG.
    const ONE_PIXEL_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    // A public-looking name the policy accepts. It is never resolved: the test client sends
    // every http request to the local fake origin through an explicit proxy.
    const REDIRECTING_ORIGIN: &str = "http://redirecting-origin.example.com";

    struct FakeOrigin {
        proxy: String,
        paths: Arc<parking_lot::Mutex<Vec<String>>>,
    }

    // `/start.png` answers 302 to `/icon.png`, which answers the PNG.
    async fn fake_redirecting_origin() -> FakeOrigin {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bound fake origin");
        let addr = listener.local_addr().expect("fake origin address");
        let paths = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let seen = Arc::clone(&paths);
        let router =
            axum::Router::new().fallback(axum::routing::any(move |request: Request<Body>| {
                let seen = Arc::clone(&seen);
                async move {
                    let path = request.uri().path().to_owned();
                    seen.lock().push(path.clone());
                    let builder = Response::builder();
                    match path.as_str() {
                        "/start.png" => builder
                            .status(StatusCode::FOUND)
                            .header(header::LOCATION, "/icon.png")
                            .body(Body::empty()),
                        "/icon.png" => builder
                            .status(StatusCode::OK)
                            .header(header::CONTENT_TYPE, "image/png")
                            .body(Body::from(
                                general_purpose::STANDARD
                                    .decode(ONE_PIXEL_PNG)
                                    .expect("png fixture"),
                            )),
                        _ => builder.status(StatusCode::NOT_FOUND).body(Body::empty()),
                    }
                    .expect("fake origin response")
                }
            }));
        tokio::spawn(async move {
            axum::serve(listener, router).await.expect("fake origin");
        });
        FakeOrigin {
            proxy: format!("http://{addr}"),
            paths,
        }
    }

    fn proxied_app(storage_root: &Path, proxy: &str) -> Arc<AppState> {
        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::http(proxy).expect("fake origin proxy"))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("proxied test client");
        Arc::new(AppState::for_tests_with_external_client(
            local_storage_config(storage_root),
            Arc::new(crate::metrics::Metrics::new()),
            reqwest_middleware::ClientBuilder::new(client).build(),
        ))
    }

    async fn external_metadata(app: &Arc<AppState>, follow_redirects: Option<bool>) -> Response {
        let mut body = serde_json::json!({
            "version": 2,
            "type": "external",
            "url": format!("{REDIRECTING_ORIGIN}/start.png"),
            "nsfw": "allow",
            "with_base64": true,
        });
        if let Some(follow) = follow_redirects {
            body["follow_redirects"] = serde_json::Value::Bool(follow);
        }
        metadata_handler(
            State(Arc::clone(app)),
            authorized_headers(),
            json_request(body.to_string()),
        )
        .await
    }

    #[tokio::test]
    async fn external_metadata_refuses_a_redirect_when_asked_not_to_follow() {
        let tmp = tempfile::tempdir().expect("temp storage root");
        let origin = fake_redirecting_origin().await;
        let app = proxied_app(&tmp.path().canonicalize().expect("root"), &origin.proxy);

        let response = external_metadata(&app, Some(false)).await;
        assert_eq!(StatusCode::BAD_GATEWAY, response.status());
        let reason = response
            .extensions()
            .get::<crate::request_log::ErrorReason>()
            .expect("a refusal has an error reason")
            .clone();
        assert_eq!("metadata_external_redirect_refused", reason.code);
        assert_eq!(vec!["/start.png".to_owned()], *origin.paths.lock());
    }

    #[tokio::test]
    async fn external_metadata_follows_a_redirect_by_default() {
        let tmp = tempfile::tempdir().expect("temp storage root");
        let origin = fake_redirecting_origin().await;
        let app = proxied_app(&tmp.path().canonicalize().expect("root"), &origin.proxy);

        for follow_redirects in [None, Some(true)] {
            origin.paths.lock().clear();
            let response = external_metadata(&app, follow_redirects).await;
            assert_eq!(StatusCode::OK, response.status(), "{follow_redirects:?}");
            let metadata: serde_json::Value =
                serde_json::from_str(&response_body(response).await).expect("metadata json");
            assert_eq!("image/png", metadata["content_type"]);
            assert_eq!(ONE_PIXEL_PNG, metadata["base64"]);
            assert_eq!(
                vec!["/start.png".to_owned(), "/icon.png".to_owned()],
                *origin.paths.lock(),
                "{follow_redirects:?}"
            );
        }
    }

    #[test]
    fn only_the_metadata_request_carries_the_redirect_flag() {
        let request: MetadataRequest = serde_json::from_str(
            r#"{"version":2,"type":"external","url":"https://a.example.com/x.png","nsfw":"allow","follow_redirects":false}"#,
        )
        .expect("metadata request");
        assert!(matches!(
            request.into_media_input(),
            Ok(MediaInput::External {
                follow_redirects: false,
                ..
            })
        ));
        let request: MetadataRequest = serde_json::from_str(
            r#"{"version":2,"type":"external","url":"https://a.example.com/x.png","nsfw":"allow"}"#,
        )
        .expect("metadata request");
        assert!(matches!(
            request.into_media_input(),
            Ok(MediaInput::External {
                follow_redirects: true,
                ..
            })
        ));
        let frames: FramesRequest = serde_json::from_str(
            r#"{"type":"external","url":"https://a.example.com/x.png","follow_redirects":false}"#,
        )
        .expect("frames request");
        assert!(matches!(
            frames.into_metadata_request().into_media_input(),
            Ok(MediaInput::External {
                follow_redirects: true,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn sniff_requires_the_internal_bearer_secret() {
        let (_tmp, app) = local_storage_app();
        store_upload(&app, "x.js", &mpeg_ts_segment(), "text/javascript").await;
        let body = r#"{"type":"upload","upload_filename":"x.js"}"#;

        let response = sniff_handler(
            State(Arc::clone(&app)),
            HeaderMap::new(),
            json_request(body.to_owned()),
        )
        .await;
        assert_eq!(StatusCode::UNAUTHORIZED, response.status());
        assert_eq!("Unauthorized", response_body(response).await);

        let mut wrong_secret = HeaderMap::new();
        wrong_secret.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer other"),
        );
        let response = sniff_handler(State(app), wrong_secret, json_request(body.to_owned())).await;
        assert_eq!(StatusCode::UNAUTHORIZED, response.status());
    }

    /// One second of 16-bit mono 48 kHz PCM (a square wave), as a WAV file.
    fn square_wave_wav() -> Vec<u8> {
        let samples: u32 = 48_000;
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + samples * 2).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&48_000u32.to_le_bytes());
        wav.extend_from_slice(&96_000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(samples * 2).to_le_bytes());
        for index in 0..samples {
            let value: i16 = if (index / 50) % 2 == 0 { 8_000 } else { -8_000 };
            wav.extend_from_slice(&value.to_le_bytes());
        }
        wav
    }

    #[tokio::test]
    async fn transcode_audio_returns_ogg_opus_with_channel_and_duration_headers() {
        let (_tmp, app) = local_storage_app();
        let body = serde_json::json!({
            "type": "base64",
            "base64": general_purpose::STANDARD.encode(square_wave_wav()),
        })
        .to_string();

        let response = transcode_audio_handler(
            State(Arc::clone(&app)),
            HeaderMap::new(),
            json_request(body.clone()),
        )
        .await;
        assert_eq!(StatusCode::UNAUTHORIZED, response.status());

        let response = transcode_audio_handler(
            State(Arc::clone(&app)),
            authorized_headers(),
            json_request(body),
        )
        .await;
        assert_eq!(StatusCode::OK, response.status());
        assert_eq!("audio/ogg", response.headers()[header::CONTENT_TYPE]);
        assert_eq!("1", response.headers()[AUDIO_CHANNELS_HEADER]);
        let duration: f64 = response.headers()[AUDIO_DURATION_HEADER]
            .to_str()
            .expect("duration header")
            .parse()
            .expect("duration");
        assert!((duration - 1.0).abs() < 0.05, "{duration}");
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collected body")
            .to_bytes();
        assert_eq!(b"OggS", &bytes[..4]);
    }

    #[tokio::test]
    async fn transcode_audio_rejects_input_that_is_not_audio() {
        let (_tmp, app) = local_storage_app();
        let body = serde_json::json!({
            "type": "base64",
            "base64": ONE_PIXEL_PNG,
        })
        .to_string();
        let response =
            transcode_audio_handler(State(app), authorized_headers(), json_request(body)).await;
        assert_eq!(StatusCode::BAD_REQUEST, response.status());
    }
}
