//! Devices using the unified OpenCode API: the official OpenCode apps
//! (Desktop, iOS, Android) sign in with a password shown once or a one-time
//! pairing code (docs/unified-api.md, "App credentials").
//!
//! STUB: lane A implements this file. The public items below are the
//! interface other modules rely on; keep their signatures.

use crate::AppState;
use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json, Router,
};
use serde_json::json;
use std::net::SocketAddr;
use tokio::sync::watch;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS app_devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    created_at BIGINT NOT NULL,
    last_used_at BIGINT
);
"#;

/// Pairing codes, failed-attempt counters and revocation signals.
#[derive(Clone, Default)]
pub struct Apps {}

/// A device that passed [`authenticate`].
#[derive(Clone)]
pub struct Device {
    pub id: String,
    pub name: String,
    /// Becomes `true` when the device is revoked. Long-lived responses
    /// (event streams, sockets) must end when it does.
    pub revoked: watch::Receiver<bool>,
}

/// Admin routes under `/api/apps` and the public `GET /auth/connect/{code}`.
pub fn routes() -> Router<AppState> {
    Router::new()
}

/// Authenticates a unified-API request with Basic `opencode:<token>` or the
/// `auth_token` query parameter (base64 of `opencode:<token>`), as OpenCode
/// does. `query` is the raw query string; `peer` the TCP peer when known.
/// On failure returns the response to send as is: OpenCode's 401 body, with
/// `www-authenticate` only when `Sec-Fetch-Mode` is absent or `navigate`, or
/// 429 when this address failed too often.
#[allow(clippy::result_large_err)]
pub fn authenticate(
    _state: &AppState,
    headers: &HeaderMap,
    _query: Option<&str>,
    _peer: Option<SocketAddr>,
) -> Result<Device, Response> {
    Err(unauthorized(headers))
}

/// OpenCode's cross-site check (`server/src/request-site.ts`): a browser
/// request from another site to `/api/*` that navigates, or carries an Origin
/// OpenCode's CORS list does not allow, gets 403
/// `{"_tag":"ForbiddenError","message":"Cross-site requests to the API are not allowed"}`.
/// Returns that response, or `None` to continue. Native apps send no
/// `Sec-Fetch-*` headers and pass.
pub fn reject_cross_site(_state: &AppState, _headers: &HeaderMap) -> Option<Response> {
    None
}

/// OpenCode's 401 (`server/src/middleware/authorization.ts:64-79`).
pub fn unauthorized(headers: &HeaderMap) -> Response {
    let mode = headers
        .get("sec-fetch-mode")
        .and_then(|v| v.to_str().ok());
    let mut response = (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "_tag": "UnauthorizedError", "message": "Authentication required" })),
    )
        .into_response();
    if mode.is_none_or(|m| m == "navigate") {
        response.headers_mut().insert(
            "www-authenticate",
            axum::http::HeaderValue::from_static("Basic realm=\"Secure Area\""),
        );
    }
    response
}
