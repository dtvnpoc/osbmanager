//! HTTP and WebSocket traffic for the unified API, carried to a computer over
//! the plugin's multiplexed tunnel (docs/unified-api.md, "Transport to
//! computers: plugin tunnel").
//!
//! STUB: lane B implements this file. The public items below are the
//! interface other modules rely on; keep their signatures.

use crate::{ApiError, AppState, Result};
use axum::{
    body::Body,
    http::{Method, StatusCode},
    Router,
};

/// Open tunnels by client.
#[derive(Clone, Default)]
pub struct Tunnels {}

impl Tunnels {
    /// The client's control socket `generation` closed: reset its tunnel.
    pub fn client_offline(&self, _client: &str, _generation: &str) {}
}

/// `GET /ws/client/tunnel`, dialled by the plugin.
pub fn routes() -> Router<AppState> {
    Router::new()
}

pub struct TunnelRequest {
    pub method: Method,
    /// Path and query, starting with `/api/`, already in the computer's
    /// own paths and IDs.
    pub path: String,
    /// Request headers to pass on (the plugin drops any others).
    pub headers: Vec<(String, String)>,
    /// `None` for a request without a body.
    pub body: Option<Body>,
}

pub struct TunnelResponse {
    pub status: StatusCode,
    pub headers: Vec<(String, String)>,
    /// Streams as the computer sends it, so event streams work; the tunnel
    /// grants credit as this body is read.
    pub body: Body,
}

/// Sends one HTTP request to a computer, opening its tunnel when needed.
/// Fails with 503 when the computer is offline, its plugin has no tunnel
/// support, or the tunnel did not open within 10 seconds.
pub async fn request(
    _state: &AppState,
    _client_id: &str,
    _request: TunnelRequest,
) -> Result<TunnelResponse> {
    Err(ApiError::unavailable("Computer tunnel unavailable"))
}
