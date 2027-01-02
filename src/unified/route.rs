//! Request handling for the unified API (docs/unified-api.md, "Routing").

use super::{
    computers,
    paths::{self, Platform},
    rewrite::{self, RewriteError},
    Computer,
};
use crate::{
    apps::{self, Device},
    tunnel::{
        self, SocketAnswer, SocketRequest, TunnelRequest, TunnelResponse, TunnelSocket, WsFrame,
    },
    AppState,
};
use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{CloseFrame, Message as WsMessage, WebSocket, WebSocketUpgrade},
        ConnectInfo, FromRequestParts, Request, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{future::join_all, stream, SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::{convert::Infallible, net::SocketAddr, time::Duration};
use tokio::sync::{mpsc, watch};

/// First path segments of OSB's own `/api` routes (none is an OpenCode one).
const OSB_NAMESPACES: &[&str] = &[
    "apps",
    "client",
    "clients",
    "devices",
    "login",
    "logout",
    "me",
    "sandboxes",
    "setup",
    "sync",
    "vscode",
    "webhooks",
];
const MAX_JSON: usize = 64 * 1024 * 1024;
const VIRTUAL_TMP: &str = "/.osb-tmp";
const VERSION: &str = "2.6.7";
const FORWARD_HEADERS: &[&str] = &[
    "accept",
    "content-type",
    "x-opencode-capabilities",
    "x-opencode-ticket",
    // Desktop's live browser tunnel (single-use ticket bound to one attachment).
    "x-opencode-browser-ticket",
    "x-opencode-browser-session",
    "x-opencode-browser-connection",
    "x-opencode-browser-protocol",
    "last-event-id",
    "if-none-match",
    "if-match",
    "if-modified-since",
    "range",
];
const RETURN_HEADERS: &[&str] = &[
    "content-type",
    "etag",
    "cache-control",
    "content-disposition",
    "last-modified",
    "content-range",
    "accept-ranges",
];

/* ---------- OpenCode-shaped errors ---------- */

fn error(status: StatusCode, tag: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(json!({ "_tag": tag, "message": message.into() })),
    )
        .into_response()
}

fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "NotFoundError", "Not found")
}

fn invalid(message: &str) -> Response {
    error(StatusCode::BAD_REQUEST, "InvalidRequestError", message)
}

fn invalid_cursor() -> Response {
    error(
        StatusCode::BAD_REQUEST,
        "InvalidCursorError",
        "Invalid cursor",
    )
}

fn offline(seg: &str) -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "ServiceUnavailableError",
        format!("{seg} is offline"),
    )
}

fn session_not_found(id: &str) -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "_tag": "SessionNotFoundError", "sessionID": id, "message": format!("Session not found: {id}") })),
    )
        .into_response()
}

fn rewrite_error(error: RewriteError) -> Response {
    match error {
        RewriteError::Conflict => invalid("Path is on another computer"),
        RewriteError::Invalid => invalid("Invalid path"),
    }
}

fn upstream_error(error: crate::ApiError) -> Response {
    let tag = match error.status() {
        StatusCode::NOT_FOUND => "NotFoundError",
        StatusCode::PAYLOAD_TOO_LARGE => "InvalidRequestError",
        StatusCode::GATEWAY_TIMEOUT | StatusCode::SERVICE_UNAVAILABLE => "ServiceUnavailableError",
        _ => "UnknownError",
    };
    self::error(error.status(), tag, error.message())
}

/* ---------- query strings ---------- */

/// Decoded query pairs, in order. Keys and values are form-decoded.
fn query_pairs(query: Option<&str>) -> Vec<(String, String)> {
    url::form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

fn query_string(pairs: &[(String, String)]) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish()
}

fn query_get<'a>(pairs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    pairs
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

/* ---------- the request ---------- */

#[derive(Clone)]
struct Incoming {
    device: Device,
    method: Method,
    /// Decoded path segments after `/api`.
    segments: Vec<String>,
    /// Raw path after `/api`, as sent.
    raw_path: String,
    query: Vec<(String, String)>,
    headers: HeaderMap,
}

impl Incoming {
    fn is(&self, method: Method, path: &[&str]) -> bool {
        self.method == method
            && self.segments.len() == path.len()
            && self.segments.iter().zip(path).all(|(a, b)| a == b)
    }

    /// The virtual directory of the request: query (`location[directory]` wins,
    /// then `directory`), then the `x-opencode-directory` header.
    fn directory(&self) -> Option<String> {
        query_get(&self.query, "location[directory]")
            .or_else(|| query_get(&self.query, "directory"))
            .map(str::to_owned)
            .or_else(|| {
                let raw = self.headers.get("x-opencode-directory")?.to_str().ok()?;
                rewrite::decode(raw)
            })
            .filter(|d| !d.is_empty())
    }
}

/// `/api/*` requests that reach neither OSB's own routes nor the SPA.
pub(super) async fn handle(
    State(state): State<AppState>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    request: Request,
) -> Response {
    let (mut parts, body) = request.into_parts();
    let path = parts.uri.path().to_owned();
    let query = parts.uri.query().map(str::to_owned);
    let query = query.as_deref();
    // Unknown paths under OSB's own namespaces stay OSB's plain 404, so a
    // typo in the manager UI never turns into an app sign-in prompt.
    let first = path.trim_start_matches('/').split('/').nth(1).unwrap_or("");
    if OSB_NAMESPACES.contains(&first) {
        return StatusCode::NOT_FOUND.into_response();
    }
    if let Some(rejected) = apps::reject_cross_site(&state, &parts.headers) {
        if !is_artifact_view(&path) {
            return rejected;
        }
    }
    let raw_path = path.strip_prefix("/api").unwrap_or_default().to_owned();
    let segments = decode_segments(&raw_path);
    let pairs: Vec<(String, String)> = query_pairs(query)
        .into_iter()
        .filter(|(k, _)| k != "auth_token")
        .collect();

    // WebSockets (terminals, client MCP). Apps open them with a ticket from
    // the matching `connect-token` call and no credentials, as with OpenCode.
    let wants_socket = parts.method == Method::GET
        && parts
            .headers
            .get(header::UPGRADE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let scope = segments
        .as_deref()
        .filter(|_| wants_socket)
        .and_then(|s| socket_scope(s, &pairs));
    let ticket = scope.as_deref().and_then(|scope| {
        // The browser tunnel carries its ticket only in a header, never the URL.
        let ticket = if scope == BROWSER_SCOPE {
            parts
                .headers
                .get("x-opencode-browser-ticket")?
                .to_str()
                .ok()?
                .trim()
        } else {
            query_get(&pairs, "ticket")?
        };
        state.unified.take_ticket(ticket, scope)
    });
    let (device, ticket_client) = match ticket {
        Some(ticket) => (ticket.device, Some(ticket.client)),
        None => {
            let peer = peer.map(|Extension(ConnectInfo(addr))| addr);
            match apps::authenticate(&state, &parts.headers, query, peer) {
                Ok(device) => (device, None),
                Err(response) => return response,
            }
        }
    };
    let Some(segments) = segments else {
        return not_found();
    };
    if blocked(&segments) {
        return not_found();
    }
    let upgrade = if wants_socket {
        if scope.is_none() {
            return not_found();
        }
        match WebSocketUpgrade::from_request_parts(&mut parts, &state).await {
            Ok(upgrade) => Some(upgrade),
            Err(rejection) => return rejection.into_response(),
        }
    } else {
        None
    };
    let incoming = Incoming {
        device: device.clone(),
        method: parts.method,
        segments,
        raw_path,
        query: pairs,
        headers: parts.headers,
    };
    if let Some(upgrade) = upgrade {
        return socket(state, device, incoming, ticket_client, upgrade).await;
    }
    let revoked = device.revoked.clone();
    // A request still waiting for its answer (Desktop's browser attach is
    // held open until the browser goes away) also ends on revoke.
    let mut waiting = device.revoked.clone();
    tokio::select! {
        response = dispatch(state, device, incoming, body) => end_on_revoke(response, revoked),
        _ = waiting.wait_for(|revoked| *revoked) => {
            error(StatusCode::UNAUTHORIZED, "UnauthorizedError", "Device revoked")
        }
    }
}

fn is_browser_rpc(segments: &[String]) -> bool {
    segments.len() == 3 && segments[0] == "rpc" && segments[1] == "experimental.browser"
}

/// Ticket scope of Desktop's live browser tunnel.
const BROWSER_SCOPE: &str = "browser";

/// Desktop holds `experimental.browser/attach` open for as long as its
/// browser is attached; it answers only when that ends.
const ATTACH_WAIT: Duration = Duration::from_secs(7 * 24 * 3600);
/// How long a location reload may take to bring the computer back.
const RELOAD_WAIT: Duration = Duration::from_secs(20);

/// The WebSocket routes apps may open, as the ticket scope they need:
/// `pty:<id>`, `persistent-pty:<id>` or `mcp:<name>`.
fn socket_scope(segments: &[String], query: &[(String, String)]) -> Option<String> {
    let s: Vec<&str> = segments.iter().map(String::as_str).collect();
    match s.as_slice() {
        ["pty", id, "connect"] if id.starts_with("pty") => Some(format!("pty:{id}")),
        ["experimental", "persistent-pty", id, "connect"] if id.starts_with("pty") => {
            Some(format!("persistent-pty:{id}"))
        }
        ["experimental", "client-mcp"] => Some(format!(
            "mcp:{}",
            query_get(query, "name").unwrap_or_default()
        )),
        ["experimental", "browser", "tunnel"] => Some(BROWSER_SCOPE.into()),
        _ => None,
    }
}

/// `POST` routes that mint a socket ticket, as the scope it is for.
fn ticket_scope(segments: &[String], query: &[(String, String)]) -> Option<String> {
    let s: Vec<&str> = segments.iter().map(String::as_str).collect();
    match s.as_slice() {
        ["pty", id, "connect-token"] if id.starts_with("pty") => Some(format!("pty:{id}")),
        ["experimental", "persistent-pty", id, "connect-token"] if id.starts_with("pty") => {
            Some(format!("persistent-pty:{id}"))
        }
        ["experimental", "client-mcp", "token"] => Some(format!(
            "mcp:{}",
            query_get(query, "name").unwrap_or_default()
        )),
        ["rpc", "experimental.browser", "tunnel.ticket"] => Some(BROWSER_SCOPE.into()),
        _ => None,
    }
}

/// Opens the socket on the computer first, so a refusal (403 for a used
/// ticket, 404 for a gone terminal) reaches the app as that HTTP answer.
async fn socket(
    state: AppState,
    device: Device,
    request: Incoming,
    ticket_client: Option<String>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let all = match computers(&state, &device) {
        Ok(all) => all,
        Err(e) => return upstream_error(e),
    };
    let online: Vec<Computer> = all
        .iter()
        .filter(|(_, online)| *online)
        .map(|(c, _)| c.clone())
        .collect();
    let computer = match ticket_client {
        // The ticket came from this computer: the socket can only work there.
        Some(id) => match all.iter().find(|(c, _)| c.id == id) {
            Some((c, _)) => c.clone(),
            None => return not_found(),
        },
        None => {
            let directory = request.directory();
            match target(
                &state,
                &all,
                &online,
                &request,
                directory.as_deref(),
                &BodyHints::default(),
            )
            .await
            {
                Ok(c) => c,
                Err(response) => return response,
            }
        }
    };
    if !online.iter().any(|c| c.id == computer.id) {
        return offline(&computer.seg);
    }
    let (path, mut headers, _) = match outgoing(&state, &computer, &request).await {
        Ok(parts) => parts,
        Err(response) => return response,
    };
    if let Some(protocols) = request
        .headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|v| v.to_str().ok())
    {
        headers.push(("sec-websocket-protocol".into(), protocols.to_owned()));
    }
    match tunnel::socket(&state, &computer.id, SocketRequest { path, headers }).await {
        Err(e) => upstream_error(e),
        Ok(SocketAnswer::Refused(response)) => answer(&state, &computer, response, false).await,
        Ok(SocketAnswer::Open(remote)) => {
            let mut upgrade = upgrade
                .max_message_size(tunnel::MAX_WS_MESSAGE)
                .max_frame_size(tunnel::MAX_WS_MESSAGE);
            if let Some(protocol) = remote.protocol.clone() {
                upgrade = upgrade.protocols([protocol]);
            }
            let revoked = device.revoked.clone();
            upgrade.on_upgrade(move |socket| relay(socket, remote, revoked))
        }
    }
}

/// Codes an endpoint may put in a close frame; others become 1000.
fn sendable_close(code: u16) -> u16 {
    match code {
        1000..=1003 | 1007..=1014 | 3000..=4999 => code,
        _ => 1000,
    }
}

/// Copies messages both ways until either side closes, the device is
/// revoked, or the computer goes away.
async fn relay(socket: WebSocket, mut remote: TunnelSocket, mut revoked: watch::Receiver<bool>) {
    let (mut app_tx, mut app_rx) = socket.split();
    let to_computer = remote.sender();
    let mut app_closed = false;
    // After the app closes, the computer gets a moment to answer with its own close.
    let deadline = tokio::time::sleep(Duration::from_secs(365 * 24 * 3600));
    tokio::pin!(deadline);
    // Also ends when the sender is gone: a revoked device's is dropped.
    let revoked_now = async move {
        let _ = revoked.wait_for(|revoked| *revoked).await;
    };
    tokio::pin!(revoked_now);
    loop {
        tokio::select! {
            _ = &mut revoked_now => {
                let _ = app_tx
                    .send(WsMessage::Close(Some(CloseFrame { code: 4401, reason: "Device revoked".into() })))
                    .await;
                let _ = to_computer.send(WsFrame::Close(1000, String::new())).await;
                break;
            }
            _ = &mut deadline, if app_closed => break,
            message = app_rx.next(), if !app_closed => match message {
                Some(Ok(WsMessage::Text(text))) => {
                    if !to_computer.send(WsFrame::Text(text.as_str().to_owned())).await {
                        break;
                    }
                }
                Some(Ok(WsMessage::Binary(bytes))) => {
                    if !to_computer.send(WsFrame::Binary(bytes)).await {
                        break;
                    }
                }
                Some(Ok(WsMessage::Close(frame))) => {
                    app_closed = true;
                    let (code, reason) = frame
                        .map(|f| (f.code, f.reason.as_str().to_owned()))
                        .unwrap_or((1005, String::new()));
                    if !to_computer.send(WsFrame::Close(code, reason)).await {
                        break;
                    }
                    deadline.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(5));
                }
                Some(Ok(_)) => {} // Pings are answered by axum.
                _ => break,
            },
            frame = remote.recv() => match frame {
                Some(WsFrame::Text(text)) => {
                    if !app_closed && app_tx.send(WsMessage::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                Some(WsFrame::Binary(bytes)) => {
                    if !app_closed && app_tx.send(WsMessage::Binary(bytes)).await.is_err() {
                        break;
                    }
                }
                Some(WsFrame::Close(code, reason)) => {
                    if !app_closed {
                        let frame = CloseFrame { code: sendable_close(code), reason: reason.into() };
                        let _ = app_tx.send(WsMessage::Close(Some(frame))).await;
                    }
                    break;
                }
                None => {
                    if !app_closed {
                        let frame = CloseFrame { code: 1011, reason: "Computer went away".into() };
                        let _ = app_tx.send(WsMessage::Close(Some(frame))).await;
                    }
                    break;
                }
            },
        }
    }
    let _ = app_tx.close().await;
}

/// Revoking a device ends its long-lived answers (forwarded event streams
/// such as `session/{id}/log?follow`); `/api/event` also checks itself.
fn end_on_revoke(response: Response, mut revoked: watch::Receiver<bool>) -> Response {
    let streaming = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream"));
    if !streaming {
        return response;
    }
    let (parts, body) = response.into_parts();
    let stop = async move {
        // Also ends when the sender is gone: a revoked device's is dropped.
        let _ = revoked.wait_for(|revoked| *revoked).await;
    };
    let body = Body::from_stream(body.into_data_stream().take_until(stop));
    Response::from_parts(parts, body)
}

fn is_artifact_view(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let mut parts = lower.trim_start_matches('/').split('/');
    parts.next() == Some("api")
        && parts.next() == Some("experimental")
        && parts.next() == Some("artifacts")
        && parts.next().is_some_and(|id| !id.is_empty())
        && parts.next() == Some("view")
}

fn decode_segments(raw: &str) -> Option<Vec<String>> {
    if raw.is_empty() {
        return Some(Vec::new());
    }
    // A trailing slash is kept by `forward` from `raw_path`, not as a segment.
    let rest = raw.strip_prefix('/')?;
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    if rest.is_empty() {
        return Some(Vec::new());
    }
    rest.split('/')
        .map(|segment| {
            // `//` would reach a different route on the computer.
            if segment.is_empty() {
                return None;
            }
            let decoded = rewrite::decode(segment)?;
            (!decoded.contains(['/', '\\', '\0']) && decoded != "." && decoded != "..")
                .then_some(decoded)
        })
        .collect()
}

/// Routes no app may reach (docs/unified-api.md, "Blocked").
fn blocked(segments: &[String]) -> bool {
    let lower: Vec<String> = segments.iter().map(|s| s.to_ascii_lowercase()).collect();
    let first = lower.first().map(String::as_str);
    let second = lower.get(1).map(String::as_str);
    matches!(first, Some("pair" | "debug"))
        || (first == Some("rpc") && second.is_some_and(|s| s.starts_with("osbplugin")))
        || (first == Some("experimental") && second == Some("machine"))
}

async fn dispatch(state: AppState, device: Device, request: Incoming, body: Body) -> Response {
    let all = match computers(&state, &device) {
        Ok(all) => all,
        Err(e) => return upstream_error(e),
    };
    let online: Vec<Computer> = all
        .iter()
        .filter(|(_, online)| *online)
        .map(|(c, _)| c.clone())
        .collect();

    if request.is(Method::GET, &["info"]) {
        return info(&state, &online).await;
    }
    if request.is(Method::GET, &["event"]) {
        return events(state, device, request.query);
    }
    let directory = request.directory();
    if request.is(Method::GET, &["session"]) {
        if let Some(response) = session_list(&state, &all, &online, &request).await {
            return response;
        }
    }
    if request.is(Method::GET, &["session", "active"]) {
        return merge_data_objects(&state, &online, "/api/session/active").await;
    }
    if request.is(Method::GET, &["project"]) {
        return merge_arrays(&state, &online, &request).await;
    }
    // Folder browsing (Desktop's Open project dialog): an absolute `path`
    // decides, so the dialog can walk up from one computer to the root and
    // into another computer.
    let (request, directory) = if request.is(Method::GET, &["fs", "list"]) {
        let browsed = query_get(&request.query, "path")
            .filter(|p| p.starts_with('/'))
            .map(str::to_owned);
        match browsed.or_else(|| directory.clone()) {
            Some(dir) => {
                let trimmed = dir.trim_end_matches('/');
                if trimmed.is_empty() {
                    return virtual_root(&all);
                }
                if let Some((seg, "")) = paths::split_virtual(trimmed) {
                    if let Some(computer) = by_segment(&all, seg) {
                        if computer.platform == Platform::Windows {
                            return windows_root(computer);
                        }
                    }
                }
                let mut request = request.clone();
                request
                    .query
                    .retain(|(k, _)| k != "location[directory]" && k != "directory");
                request
                    .query
                    .push(("location[directory]".into(), trimmed.to_owned()));
                (request, Some(trimmed.to_owned()))
            }
            None => (request, directory),
        }
    } else {
        (request, directory)
    };
    if request.is(Method::GET, &["location"]) && directory.is_none() {
        return match online.first() {
            Some(primary) => forward(&state, primary, &request, body).await,
            // Nothing to work in yet: the root, so folder pickers still open
            // on the list of computers.
            None => Json(json!({
                "directory": "/",
                "project": { "id": "global", "directory": "/", "canonical": "/" },
            }))
            .into_response(),
        };
    }

    // Phone notifications are the manager's own (src/push.rs): the push API
    // and the iOS notify plugin's pairing never reach a computer.
    let push_route = matches!(
        request
            .segments
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .as_slice(),
        ["experimental", "push", ..] | ["rpc", "mobile-notifications", ..]
    );
    if push_route {
        let bytes = match axum::body::to_bytes(body, MAX_JSON).await {
            Ok(bytes) => bytes,
            Err(_) => return invalid("Request body too large"),
        };
        return match crate::push::handle(
            &state,
            &device,
            &request.method,
            &request.segments,
            &bytes,
        )
        .await
        {
            Some((204, _)) => StatusCode::NO_CONTENT.into_response(),
            Some((code, value)) => (
                StatusCode::from_u16(code).unwrap_or(StatusCode::OK),
                Json(value),
            )
                .into_response(),
            None => (
                StatusCode::NOT_FOUND,
                Json(json!({ "_tag": "NotFound", "message": "Not found" })),
            )
                .into_response(),
        };
    }

    // A JSON body may name the computer (`location.directory`, `directory`,
    // `sessionID`, `projectID`), so read it before choosing.
    // `replay` is the body again for a second try on another computer (below);
    // only bodies already read (JSON) or absent can be sent twice.
    let (body, hints, replay) =
        if is_json(&request.headers) && !matches!(request.method, Method::GET | Method::HEAD) {
            let bytes = match axum::body::to_bytes(body, MAX_JSON).await {
                Ok(bytes) => bytes,
                Err(_) => return invalid("Request body too large"),
            };
            crate::push::note_request(&state, &request.method, &request.segments, &bytes);
            let hints = serde_json::from_slice::<Value>(&bytes)
                .map(|v| body_hints(&v))
                .unwrap_or_default();
            (Body::from(bytes.clone()), hints, Some(bytes))
        } else if matches!(request.method, Method::GET | Method::HEAD | Method::DELETE) {
            (body, BodyHints::default(), Some(axum::body::Bytes::new()))
        } else {
            (body, BodyHints::default(), None)
        };
    let directory = directory.or_else(|| hints.directory.clone());
    match target(
        &state,
        &all,
        &online,
        &request,
        directory.as_deref(),
        &hints,
    )
    .await
    {
        Ok(computer) => {
            if !online.iter().any(|c| c.id == computer.id) {
                return offline(&computer.seg);
            }
            // The owner came from the cache: a session moved to another computer
            // (export, import, delete) is "not found" on the old one. Ask again.
            let cached = session_id_in_path(&request)
                .filter(|id| state.unified.owner(id).as_deref() == Some(computer.id.as_str()));
            if request.is(Method::POST, &["location", "reload"]) {
                return reload(&state, &computer, &request, body).await;
            }
            let response = forward(&state, &computer, &request, body).await;
            if request.is(Method::GET, &["plugin"]) {
                return with_notify_plugin(response).await;
            }
            if response.status() != StatusCode::NOT_FOUND {
                return response;
            }
            let (Some(id), Some(again)) = (cached, replay) else {
                return response;
            };
            state.unified.forget(&id);
            let others: Vec<Computer> = online
                .iter()
                .filter(|c| c.id != computer.id)
                .cloned()
                .collect();
            match owner(&state, &all, &others, &id, "session").await {
                Ok(other) => forward(&state, &other, &request, Body::from(again)).await,
                Err(_) => {
                    // Not elsewhere either: the 404 was about something in the
                    // session (a sub-route, a message), not the session.
                    state.unified.learn(&id, &computer.id);
                    response
                }
            }
        }
        Err(response) => response,
    }
}

fn is_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("application/json"))
}

#[derive(Default)]
struct BodyHints {
    directory: Option<String>,
    session: Option<String>,
    project_seg: Option<String>,
}

/// Top-level fields of a JSON body that say which computer it is for.
fn body_hints(value: &Value) -> BodyHints {
    let text = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let directory = value
        .pointer("/location/directory")
        .and_then(text)
        .or_else(|| value.get("directory").and_then(text))
        .filter(|d| d.starts_with('/'));
    let session = ["sessionID", "parentID"]
        .iter()
        .find_map(|k| value.get(*k).and_then(text))
        .filter(|s| s.starts_with("ses"));
    let project_seg = value
        .get("projectID")
        .and_then(Value::as_str)
        .and_then(rewrite::split_project_id)
        .map(|(seg, _)| seg.to_owned());
    BodyHints {
        directory,
        session,
        project_seg,
    }
}

/* ---------- local answers ---------- */

/// `GET /api/plugin` plus the manager's notify plugin, which the iOS app looks
/// for before pairing (src/push.rs).
async fn with_notify_plugin(response: Response) -> Response {
    if !response.status().is_success() {
        return response;
    }
    let (parts, body) = response.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, MAX_JSON).await else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) else {
        return Response::from_parts(parts, Body::from(bytes));
    };
    let list = if value["data"].is_array() {
        value["data"].as_array_mut()
    } else {
        value.as_array_mut()
    };
    if let Some(list) = list {
        if !list.iter().any(|p| p["id"] == crate::push::NOTIFY_PLUGIN) {
            list.push(crate::push::plugin_entry());
        }
    }
    let mut parts = parts;
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.remove(header::CONTENT_ENCODING);
    Response::from_parts(parts, Body::from(value.to_string()))
}

async fn info(state: &AppState, online: &[Computer]) -> Response {
    Json(json!({
        "version": VERSION,
        "pid": 0,
        "hostname": "OSB Manager",
        "urls": [state.config.public_url.trim_end_matches('/')],
        "paths": { "tmp": VIRTUAL_TMP },
        "capabilities": { "persistentPty": persistent_pty(state, online).await },
    }))
    .into_response()
}

/// Persistent terminals only when every computer taking part runs them, so an
/// app never asks one that can't.
async fn persistent_pty(state: &AppState, online: &[Computer]) -> bool {
    if online.is_empty() {
        return false;
    }
    let checks = online.iter().map(|computer| async move {
        if let Some(known) = state.unified.persistent_pty(&computer.id) {
            return known;
        }
        let Ok(response) = tunnel::request(state, &computer.id, get("/api/info")).await else {
            return false;
        };
        let Ok(bytes) = axum::body::to_bytes(response.body, 1 << 20).await else {
            return false;
        };
        let value: Value = serde_json::from_slice(&bytes).unwrap_or_default();
        let available = value["capabilities"]["persistentPty"] == true;
        state.unified.set_persistent_pty(&computer.id, available);
        if let Some(tmp) = value["paths"]["tmp"].as_str() {
            if paths::is_absolute(computer.platform, tmp) {
                state.unified.set_temp_dir(&computer.id, tmp.to_owned());
            }
        }
        available
    });
    join_all(checks).await.into_iter().all(|ok| ok)
}

/// `/`: one folder per computer the apps can reach (online, with a plugin
/// that has the tunnel).
fn virtual_root(all: &[(Computer, bool)]) -> Response {
    let data: Vec<Value> = all
        .iter()
        .filter(|(_, online)| *online)
        .map(|(c, _)| json!({ "path": format!("{}/", c.seg), "type": "directory" }))
        .collect();
    Json(json!({ "location": { "directory": "/" }, "data": data })).into_response()
}

/// `/<seg>` of a Windows computer: its drive. Entries are relative to `/`,
/// because clients read a bare `C:` as a drive of their own.
fn windows_root(computer: &Computer) -> Response {
    let drive = computer
        .home
        .get(..2)
        .filter(|d| d.as_bytes()[0].is_ascii_alphabetic() && d.as_bytes()[1] == b':')
        .unwrap_or("C:")
        .to_ascii_uppercase();
    Json(json!({
        "location": { "directory": "/" },
        "data": [{ "path": format!("{}/{drive}/", computer.seg), "type": "directory" }],
    }))
    .into_response()
}

/* ---------- choosing the computer ---------- */

fn by_segment<'a>(all: &'a [(Computer, bool)], seg: &str) -> Option<&'a Computer> {
    all.iter().map(|(c, _)| c).find(|c| c.seg == seg)
}

fn session_id_in_path(request: &Incoming) -> Option<String> {
    let s = &request.segments;
    match (s.first().map(String::as_str), s.get(1)) {
        (Some("session"), Some(id)) if id.starts_with("ses") => Some(id.clone()),
        (Some("experimental"), _) if s.get(1).map(String::as_str) == Some("session") => {
            s.get(2).filter(|id| id.starts_with("ses")).cloned()
        }
        _ => None,
    }
}

fn session_id_in(request: &Incoming) -> Option<String> {
    session_id_in_path(request).or_else(|| {
        ["sessionID", "parentID"].iter().find_map(|key| {
            query_get(&request.query, key)
                .filter(|v| v.starts_with("ses"))
                .map(str::to_owned)
        })
    })
}

/// A terminal id in the path, with the kind of lookup that finds its computer.
fn pty_id_in(request: &Incoming) -> Option<(String, &'static str)> {
    let s = &request.segments;
    match (s.first().map(String::as_str), s.get(1).map(String::as_str)) {
        (Some("pty"), Some(id)) if id.starts_with("pty") => Some((id.to_owned(), "pty")),
        (Some("experimental"), Some("persistent-pty")) => s
            .get(2)
            .filter(|id| id.starts_with("pty"))
            .map(|id| (id.clone(), "persistent-pty")),
        _ => None,
    }
}

fn project_seg_in(request: &Incoming) -> Option<String> {
    let s = &request.segments;
    let from_path = (s.first().map(String::as_str) == Some("project"))
        .then(|| s.get(1))
        .flatten()
        .and_then(|id| rewrite::split_project_id(id))
        .map(|(seg, _)| seg.to_owned());
    from_path.or_else(|| {
        ["projectID", "project"].iter().find_map(|key| {
            query_get(&request.query, key)
                .and_then(rewrite::split_project_id)
                .map(|(seg, _)| seg.to_owned())
        })
    })
}

async fn target(
    state: &AppState,
    all: &[(Computer, bool)],
    online: &[Computer],
    request: &Incoming,
    directory: Option<&str>,
    hints: &BodyHints,
) -> Result<Computer, Response> {
    // An existing session or terminal in the path decides: its body may name
    // a destination (`/session/{id}/move`), which must then be on the same
    // computer (checked when the body is rewritten).
    if let Some(id) = session_id_in_path(request) {
        return owner(state, all, online, &id, "session").await;
    }
    if let Some((id, kind)) = pty_id_in(request) {
        return owner(state, all, online, &id, kind).await;
    }
    if let Some(directory) = directory {
        let (seg, _) = paths::split_virtual(directory).ok_or_else(|| invalid("Invalid path"))?;
        return by_segment(all, seg)
            .cloned()
            .ok_or_else(|| invalid("Unknown computer"));
    }
    if let Some(id) = session_id_in(request).or_else(|| hints.session.clone()) {
        return owner(state, all, online, &id, "session").await;
    }
    if let Some(seg) = project_seg_in(request).or_else(|| hints.project_seg.clone()) {
        return by_segment(all, &seg)
            .cloned()
            .ok_or_else(|| invalid("Unknown computer"));
    }
    online
        .first()
        .cloned()
        .ok_or_else(|| offline("No computer"))
}

/// The computer that owns a session or terminal: cached, else asked.
async fn owner(
    state: &AppState,
    all: &[(Computer, bool)],
    online: &[Computer],
    id: &str,
    kind: &str,
) -> Result<Computer, Response> {
    if let Some(client) = state.unified.owner(id) {
        if let Some((c, _)) = all.iter().find(|(c, _)| c.id == client) {
            return Ok(c.clone());
        }
    }
    let path = match kind {
        "session" => format!("/api/session/{}", encode(id)),
        "persistent-pty" => format!("/api/experimental/persistent-pty/{}", encode(id)),
        _ => format!("/api/pty/{}", encode(id)),
    };
    let lookups = online.iter().map(|computer| {
        let path = path.clone();
        async move {
            let response = tunnel::request(state, &computer.id, get(&path))
                .await
                .ok()?;
            let found = response.status == StatusCode::OK;
            drop(response);
            found.then(|| computer.clone())
        }
    });
    let found = join_all(lookups).await.into_iter().flatten().next();
    match found {
        Some(computer) => {
            state.unified.learn(id, &computer.id);
            Ok(computer)
        }
        // It may be on a computer that is away: say so rather than "not found",
        // so apps keep it and try again later.
        None if all.iter().any(|(_, online)| !online) => {
            let away: Vec<&str> = all
                .iter()
                .filter(|(_, online)| !online)
                .map(|(c, _)| c.seg.as_str())
                .collect();
            Err(error(
                StatusCode::SERVICE_UNAVAILABLE,
                "ServiceUnavailableError",
                format!(
                    "Not found on the computers online; offline: {}",
                    away.join(", ")
                ),
            ))
        }
        None if kind == "session" => Err(session_not_found(id)),
        None => Err(not_found()),
    }
}

fn encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn get(path: &str) -> TunnelRequest {
    TunnelRequest {
        method: Method::GET,
        path: path.to_owned(),
        headers: vec![("accept".into(), "application/json".into())],
        body: None,
    }
}

/* ---------- forwarding to one computer ---------- */

/// Rewrites the request for `computer`, sends it, and rewrites the answer.
async fn forward(
    state: &AppState,
    computer: &Computer,
    request: &Incoming,
    body: Body,
) -> Response {
    let c = computer.rewrite();
    let (path, headers, segments) = match outgoing(state, computer, request).await {
        Ok(parts) => parts,
        Err(response) => return response,
    };

    // Body: JSON is rewritten; anything else streams through.
    let json_body = is_json(&request.headers);
    let has_body = !matches!(request.method, Method::GET | Method::HEAD);
    let body = if !has_body {
        None
    } else if json_body {
        let bytes = match axum::body::to_bytes(body, MAX_JSON).await {
            Ok(bytes) => bytes,
            Err(_) => return invalid("Request body too large"),
        };
        if bytes.is_empty() {
            Some(Body::empty())
        } else {
            let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) else {
                return invalid("Invalid JSON body");
            };
            let original = value.clone();
            match rewrite::to_real(&c, &mut value) {
                Ok(()) => Some(Body::from(value.to_string())),
                // Desktop's browser reports carry page data (addresses, tab
                // paths), not only this manager's paths: sent as they are.
                Err(_) if is_browser_rpc(&request.segments) => {
                    Some(Body::from(original.to_string()))
                }
                Err(e) => return rewrite_error(e),
            }
        }
    } else {
        Some(body)
    };

    let is_session_list = segments == ["session"] && request.method == Method::GET;
    let deleted_session = (request.method == Method::DELETE && segments.len() == 2)
        .then(|| segments.clone())
        .filter(|s| s[0] == "session" || s[0] == "pty")
        .map(|s| s[1].clone());
    let issues_ticket = (request.method == Method::POST)
        .then(|| ticket_scope(&segments, &request.query))
        .flatten();
    let held = segments == ["rpc", "experimental.browser", "attach"];
    let response = match tunnel::request_within(
        state,
        &computer.id,
        TunnelRequest {
            method: request.method.clone(),
            path,
            headers,
            body,
        },
        if held {
            ATTACH_WAIT
        } else {
            tunnel::HEAD_TIMEOUT
        },
    )
    .await
    {
        Ok(response) => response,
        Err(e) => return upstream_error(e),
    };
    if let Some(id) = deleted_session.filter(|_| response.status.is_success()) {
        state.unified.forget(&id);
    }
    if let Some(scope) = issues_ticket.filter(|_| response.status.is_success()) {
        return remember_ticket(state, computer, response, scope, &request.device).await;
    }
    answer(state, computer, response, is_session_list).await
}

/// `POST /api/location/reload`. Reloading tears down the location, which
/// cancels the request carrying it (and may restart the OSB plugin), so the
/// answer usually never arrives: the computer resets the stream instead. That
/// means the reload happened; once the location answers again, reply as
/// OpenCode does (204).
async fn reload(state: &AppState, computer: &Computer, request: &Incoming, body: Body) -> Response {
    let response = forward(state, computer, request, body).await;
    if response.status() != StatusCode::SERVICE_UNAVAILABLE {
        return response;
    }
    let mut probe = request.clone();
    probe.method = Method::GET;
    probe.segments = vec!["location".into()];
    probe.raw_path = "/location".into();
    let deadline = tokio::time::Instant::now() + RELOAD_WAIT;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let status = forward(state, computer, &probe, Body::empty())
            .await
            .status();
        if status.is_success() {
            return StatusCode::NO_CONTENT.into_response();
        }
    }
    response
}

/// A computer issued a socket ticket to this device: remember it, so the
/// socket the app opens with only that ticket is let in (once).
async fn remember_ticket(
    state: &AppState,
    computer: &Computer,
    response: TunnelResponse,
    scope: String,
    device: &Device,
) -> Response {
    let browser = scope == BROWSER_SCOPE;
    let Ok(bytes) = axum::body::to_bytes(response.body, 1 << 20).await else {
        return error(
            StatusCode::BAD_GATEWAY,
            "ServiceUnavailableError",
            "Answer too large",
        );
    };
    if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
        let ticket = value
            .pointer("/data/ticket")
            // Plugin RPC answers (`experimental.browser/tunnel.ticket`).
            .or_else(|| value.pointer("/output/ticket"))
            .or_else(|| value.get("ticket"))
            .and_then(Value::as_str);
        if let Some(ticket) = ticket {
            state
                .unified
                .remember_ticket(ticket, &computer.id, scope, device.clone());
        }
    }
    let response = TunnelResponse {
        status: response.status,
        headers: response.headers,
        body: Body::from(bytes),
    };
    if browser {
        // Passed through as is: its `path` is the tunnel route, not a file,
        // and Desktop refuses any other value.
        return answer_raw(response);
    }
    answer(state, computer, response, false).await
}

/// A computer's answer with nothing rewritten.
fn answer_raw(response: TunnelResponse) -> Response {
    let mut builder = Response::builder().status(response.status);
    for (name, value) in &response.headers {
        let lower = name.to_ascii_lowercase();
        if RETURN_HEADERS.contains(&lower.as_str()) || lower.starts_with("x-opencode-") {
            if let Ok(value) = HeaderValue::from_str(value) {
                builder = builder.header(lower, value);
            }
        }
    }
    builder.body(response.body).unwrap_or_else(|_| not_found())
}

/// The request in the computer's own terms: path with query, and headers.
async fn outgoing(
    state: &AppState,
    computer: &Computer,
    request: &Incoming,
) -> Result<(String, Vec<(String, String)>, Vec<String>), Response> {
    let c = computer.rewrite();
    let tmp = if is_fs_write(request) {
        temp_dir(state, computer).await
    } else {
        None
    };

    // Path: project ids in `/project/{id}` lose their prefix.
    let mut segments = request.segments.clone();
    if segments.first().map(String::as_str) == Some("project") {
        if let Some(id) = segments.get_mut(1) {
            match rewrite::split_project_id(id) {
                Some((seg, real)) if seg == computer.seg => *id = real.to_owned(),
                Some(_) => return Err(invalid("Project is on another computer")),
                None => {}
            }
        }
    }
    let mut path = String::from("/api");
    for segment in &segments {
        path.push('/');
        path.push_str(&encode_segment(segment));
    }
    if request.raw_path.ends_with('/') && !segments.is_empty() {
        path.push('/');
    }

    // Query: paths and project ids back to the computer's own.
    let mut query = Vec::with_capacity(request.query.len());
    for (key, value) in &request.query {
        let value = if key == "path" {
            match (&tmp, value.strip_prefix(VIRTUAL_TMP)) {
                (Some(tmp), Some(rest)) if rest.is_empty() || rest.starts_with('/') => {
                    join_real(computer.platform, tmp, rest)
                }
                _ => rewrite::query_value_to_real(&c, key, value).map_err(rewrite_error)?,
            }
        } else if key == "cursor" && segments == ["session"] {
            unwrap_single_cursor(value, &computer.id).ok_or_else(invalid_cursor)?
        } else {
            rewrite::query_value_to_real(&c, key, value).map_err(rewrite_error)?
        };
        query.push((key.clone(), value));
    }
    if !query.is_empty() {
        path.push('?');
        path.push_str(&query_string(&query));
    }

    // Headers.
    let mut headers = Vec::new();
    for name in FORWARD_HEADERS {
        if let Some(value) = request.headers.get(*name).and_then(|v| v.to_str().ok()) {
            headers.push((name.to_string(), value.to_owned()));
        }
    }
    if let Some(raw) = request
        .headers
        .get("x-opencode-directory")
        .and_then(|v| v.to_str().ok())
    {
        let decoded = rewrite::decode(raw).ok_or_else(|| invalid("Invalid directory header"))?;
        let real =
            rewrite::query_value_to_real(&c, "directory", &decoded).map_err(rewrite_error)?;
        headers.push((
            "x-opencode-directory".into(),
            url::form_urlencoded::byte_serialize(real.as_bytes())
                .collect::<String>()
                .replace('+', "%20"),
        ));
    }

    Ok((path, headers, segments))
}

fn encode_segment(segment: &str) -> String {
    let mut out = String::new();
    for b in segment.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~:@!$&'()*+,;=".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn is_fs_write(request: &Incoming) -> bool {
    request.is(Method::POST, &["experimental", "fs", "write"])
        && query_get(&request.query, "path").is_some_and(|p| p.starts_with(VIRTUAL_TMP))
}

fn join_real(platform: Platform, base: &str, rest: &str) -> String {
    match platform {
        Platform::Windows => format!("{}{}", base.trim_end_matches('\\'), rest.replace('/', "\\")),
        Platform::Posix => format!("{}{rest}", base.trim_end_matches('/')),
    }
}

/// The computer's own temp folder, from its `/api/info`, cached.
async fn temp_dir(state: &AppState, computer: &Computer) -> Option<String> {
    if let Some(dir) = state.unified.temp_dir(&computer.id) {
        return Some(dir);
    }
    let response = tunnel::request(state, &computer.id, get("/api/info"))
        .await
        .ok()?;
    let bytes = axum::body::to_bytes(response.body, 1 << 20).await.ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let dir = value["paths"]["tmp"].as_str()?.to_owned();
    paths::is_absolute(computer.platform, &dir).then_some(())?;
    state.unified.set_temp_dir(&computer.id, dir.clone());
    Some(dir)
}

/// A computer's answer, rewritten to virtual paths and IDs.
async fn answer(
    state: &AppState,
    computer: &Computer,
    response: TunnelResponse,
    session_list: bool,
) -> Response {
    let content_type = response
        .headers
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.to_ascii_lowercase())
        .unwrap_or_default();
    let mut builder = Response::builder().status(response.status);
    for (name, value) in &response.headers {
        let lower = name.to_ascii_lowercase();
        if RETURN_HEADERS.contains(&lower.as_str()) || lower.starts_with("x-opencode-") {
            if let Ok(value) = HeaderValue::from_str(value) {
                builder = builder.header(lower, value);
            }
        }
    }
    if content_type.starts_with("application/json") {
        let Ok(bytes) = axum::body::to_bytes(response.body, MAX_JSON).await else {
            return error(
                StatusCode::BAD_GATEWAY,
                "ServiceUnavailableError",
                "Answer too large",
            );
        };
        let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) else {
            return builder
                .body(Body::from(bytes))
                .unwrap_or_else(|_| not_found());
        };
        // Only real answers say who owns what: a 404 names the session it did *not* find.
        if response.status.is_success() {
            learn_owners(state, &computer.id, &value);
        }
        rewrite::to_virtual(&computer.rewrite(), &mut value);
        if session_list {
            wrap_single_cursors(&mut value, &computer.id);
        }
        return builder
            .body(Body::from(value.to_string()))
            .unwrap_or_else(|_| not_found());
    }
    if content_type.starts_with("text/event-stream") {
        let computer = computer.clone();
        let state = state.clone();
        let body = rewrite_sse(response.body, move |mut event| {
            learn_owners(&state, &computer.id, &event);
            rewrite::to_virtual(&computer.rewrite(), &mut event);
            Some(event)
        });
        return builder.body(body).unwrap_or_else(|_| not_found());
    }
    builder.body(response.body).unwrap_or_else(|_| not_found())
}

/// Records which computer owns the sessions and terminals in an answer.
fn learn_owners(state: &AppState, client: &str, value: &Value) {
    fn walk(state: &AppState, client: &str, value: &Value, depth: usize) {
        if depth > 6 {
            return;
        }
        match value {
            Value::Object(map) => {
                for key in ["id", "sessionID"] {
                    if let Some(id) = map.get(key).and_then(Value::as_str) {
                        state.unified.learn(id, client);
                    }
                }
                for v in map.values() {
                    walk(state, client, v, depth + 1);
                }
            }
            Value::Array(items) => {
                for v in items {
                    walk(state, client, v, depth + 1);
                }
            }
            _ => {}
        }
    }
    walk(state, client, value, 0);
}

/// Rewrites each `data:` frame of an event stream; comments pass through.
fn rewrite_sse(body: Body, mut map: impl FnMut(Value) -> Option<Value> + Send + 'static) -> Body {
    let mut buffer: Vec<u8> = Vec::new();
    let mut scanned = 0;
    let stream = body.into_data_stream().map(move |chunk| {
        let chunk = chunk.map_err(std::io::Error::other)?;
        buffer.extend_from_slice(&chunk);
        let mut out = Vec::new();
        while let Some(end) = find_frame_end(&buffer, &mut scanned) {
            let frame: Vec<u8> = buffer.drain(..end + 2).collect();
            out.extend(rewrite_frame(&frame[..end], &mut map));
        }
        if buffer.len() > MAX_JSON {
            return Err(std::io::Error::other("event too large"));
        }
        Ok::<_, std::io::Error>(Bytes::from(out))
    });
    Body::from_stream(stream)
}

/// The end of the first frame. `scanned` bytes are known to hold none, so an
/// event of several MB (a message with photos) is read once, not once per chunk.
fn find_frame_end(buffer: &[u8], scanned: &mut usize) -> Option<usize> {
    let from = scanned.saturating_sub(1).min(buffer.len());
    match buffer[from..].windows(2).position(|w| w == b"\n\n") {
        Some(at) => {
            *scanned = 0;
            Some(from + at)
        }
        None => {
            *scanned = buffer.len();
            None
        }
    }
}

/// One SSE frame (without its blank line) → bytes to send, with the blank line.
fn rewrite_frame(frame: &[u8], map: &mut impl FnMut(Value) -> Option<Value>) -> Vec<u8> {
    let Ok(text) = std::str::from_utf8(frame) else {
        return Vec::new();
    };
    let data: Vec<&str> = text
        .lines()
        .filter_map(|l| l.strip_prefix("data:"))
        .map(|l| l.strip_prefix(' ').unwrap_or(l))
        .collect();
    if data.is_empty() {
        let mut out = frame.to_vec();
        out.extend_from_slice(b"\n\n");
        return out;
    }
    let Ok(value) = serde_json::from_str::<Value>(&data.join("\n")) else {
        return Vec::new();
    };
    match map(value) {
        Some(value) => format!("data: {value}\n\n").into_bytes(),
        None => Vec::new(),
    }
}

/* ---------- session list cursors ---------- */

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct MergedCursor {
    v: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    one: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    c: Option<Value>,
}

fn encode_cursor(value: &MergedCursor) -> String {
    URL_SAFE_NO_PAD.encode(serde_json::to_vec(value).unwrap_or_default())
}

fn decode_cursor(value: &str) -> Option<MergedCursor> {
    let bytes = URL_SAFE_NO_PAD.decode(value).ok()?;
    let cursor: MergedCursor = serde_json::from_slice(&bytes).ok()?;
    (cursor.v == 1).then_some(cursor)
}

/// A single computer's cursor, wrapped so later pages find their computer.
fn wrap_single_cursors(value: &mut Value, client: &str) {
    let Some(cursor) = value.get_mut("cursor").and_then(Value::as_object_mut) else {
        return;
    };
    for key in ["next", "previous"] {
        if let Some(Value::String(upstream)) = cursor.get(key) {
            let wrapped = encode_cursor(&MergedCursor {
                v: 1,
                one: Some(client.to_owned()),
                c: Some(Value::String(upstream.clone())),
            });
            cursor.insert(key.into(), Value::String(wrapped));
        }
    }
}

fn unwrap_single_cursor(value: &str, client: &str) -> Option<String> {
    let cursor = decode_cursor(value)?;
    (cursor.one.as_deref() == Some(client))
        .then(|| cursor.c?.as_str().map(str::to_owned))
        .flatten()
}

/// `GET /api/session`: one computer when filtered or continuing one
/// computer's pages; otherwise every online computer, merged.
async fn session_list(
    state: &AppState,
    all: &[(Computer, bool)],
    online: &[Computer],
    request: &Incoming,
) -> Option<Response> {
    if let Some(cursor) = query_get(&request.query, "cursor") {
        let Some(decoded) = decode_cursor(cursor) else {
            return Some(invalid_cursor());
        };
        if let Some(client) = decoded.one {
            let computer = all.iter().find(|(c, _)| c.id == client);
            return Some(match computer {
                Some((c, true)) => forward(state, c, request, Body::empty()).await,
                Some((c, false)) => offline(&c.seg),
                None => invalid_cursor(),
            });
        }
        return Some(merged_sessions(state, online, request, decoded.c).await);
    }
    let filtered = request.directory().is_some()
        || query_get(&request.query, "parentID").is_some_and(|p| p != "null")
        || query_get(&request.query, "project").is_some();
    if filtered {
        return None;
    }
    Some(merged_sessions(state, online, request, None).await)
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Default)]
struct Progress {
    cursor: Option<String>,
    skip: usize,
    done: bool,
}

async fn merged_sessions(
    state: &AppState,
    online: &[Computer],
    request: &Incoming,
    saved: Option<Value>,
) -> Response {
    let first_page = saved.is_none();
    // The cursor holds each computer's progress plus the list's query (`_q`).
    let saved: std::collections::HashMap<String, Progress> = match saved {
        Some(Value::Object(mut map)) => {
            map.remove("_q");
            match serde_json::from_value(Value::Object(map)) {
                Ok(saved) => saved,
                Err(_) => return invalid_cursor(),
            }
        }
        Some(_) => return invalid_cursor(),
        None => Default::default(),
    };
    let (limit, ascending, base_query) = match &saved_query(&request.query, first_page) {
        Some(x) => x.clone(),
        None => return invalid_cursor(),
    };
    let fetches = online.iter().filter_map(|computer| {
        let progress = saved.get(&computer.id).cloned().unwrap_or_default();
        if progress.done {
            return None;
        }
        let mut query = base_query.clone();
        if let Some(cursor) = &progress.cursor {
            query.retain(|(k, _)| k == "limit");
            query.push(("cursor".into(), cursor.clone()));
        }
        let path = format!("/api/session?{}", query_string(&query));
        Some(async move {
            let response = tunnel::request(state, &computer.id, get(&path))
                .await
                .ok()?;
            if response.status != StatusCode::OK {
                return None;
            }
            let bytes = axum::body::to_bytes(response.body, MAX_JSON).await.ok()?;
            let mut value: Value = serde_json::from_slice(&bytes).ok()?;
            learn_owners(state, &computer.id, &value);
            let next = value["cursor"]["next"].as_str().map(str::to_owned);
            rewrite::to_virtual(&computer.rewrite(), &mut value);
            let items = value["data"].as_array().cloned().unwrap_or_default();
            Some((computer.id.clone(), progress, items, next))
        })
    });
    let pages: Vec<_> = join_all(fetches).await.into_iter().flatten().collect();

    // Candidates: each computer's unused items, in its order.
    let mut candidates: Vec<(Value, String)> = Vec::new();
    for (client, progress, items, _) in &pages {
        for item in items.iter().skip(progress.skip) {
            candidates.push((item.clone(), client.clone()));
        }
    }
    let key = |v: &Value| {
        (
            v["time"]["updated"].as_f64().unwrap_or(0.0),
            v["id"].as_str().unwrap_or_default().to_owned(),
        )
    };
    candidates.sort_by(|a, b| {
        let (ka, kb) = (key(&a.0), key(&b.0));
        let order =
            ka.0.partial_cmp(&kb.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| ka.1.cmp(&kb.1));
        if ascending {
            order
        } else {
            order.reverse()
        }
    });
    // The same session on two computers (moved or imported with its ID, the old
    // copy left behind): apps key sessions by ID and break on duplicates, so only
    // the most recently updated copy is listed and that ID is routed to it.
    let keep = newest_copies(&candidates, |id| state.unified.owner(id));
    let mut seen: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for (value, _) in &candidates {
        if let Some(id) = value["id"].as_str() {
            *seen.entry(id).or_default() += 1;
        }
    }
    for &index in &keep {
        let (value, client) = &candidates[index];
        if let Some(id) = value["id"].as_str().filter(|id| seen.get(id) > Some(&1)) {
            state.unified.pin(id, client);
        }
    }
    let mut used: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut listed = Vec::new();
    for (index, (value, client)) in candidates.into_iter().enumerate() {
        if listed.len() == limit {
            break;
        }
        // A dropped copy is used up too, so it doesn't come back on the next page.
        *used.entry(client.clone()).or_default() += 1;
        // A copy hidden on an earlier page stays hidden.
        let hidden = value["id"]
            .as_str()
            .is_some_and(|id| state.unified.shadowed(id, &client));
        if keep.contains(&index) && !hidden {
            listed.push(value);
        }
    }

    // Advance each computer by what it contributed.
    let mut next_state: Map<String, Value> = Map::new();
    let mut more = false;
    for (client, progress, items, upstream_next) in &pages {
        let used = used.get(client).copied().unwrap_or(0);
        let consumed = progress.skip + used;
        let next = if consumed < items.len() {
            Progress {
                cursor: progress.cursor.clone(),
                skip: consumed,
                done: false,
            }
        } else if let Some(cursor) = upstream_next.clone() {
            Progress {
                cursor: Some(cursor),
                skip: 0,
                done: false,
            }
        } else {
            Progress {
                cursor: None,
                skip: 0,
                done: true,
            }
        };
        more |= !next.done;
        next_state.insert(
            client.clone(),
            serde_json::to_value(next).unwrap_or_default(),
        );
    }
    for (client, progress) in &saved {
        if progress.done && !next_state.contains_key(client) {
            next_state.insert(
                client.clone(),
                serde_json::to_value(progress).unwrap_or_default(),
            );
        }
    }
    let next = more.then(|| {
        let mut c = next_state.clone();
        c.insert(
            "_q".into(),
            json!({ "limit": limit, "asc": ascending, "q": base_query }),
        );
        encode_cursor(&MergedCursor {
            v: 1,
            one: None,
            c: Some(Value::Object(c)),
        })
    });
    Json(json!({ "data": listed, "cursor": { "previous": null, "next": next } })).into_response()
}

/// Indexes of the copies to list: one per session ID, the newest `time.updated`
/// (on a tie, the computer the ID already routes to).
fn newest_copies(
    items: &[(Value, String)],
    owner: impl Fn(&str) -> Option<String>,
) -> std::collections::HashSet<usize> {
    let updated = |v: &Value| v["time"]["updated"].as_f64().unwrap_or(0.0);
    let mut best: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (index, (value, client)) in items.iter().enumerate() {
        let Some(id) = value["id"].as_str() else {
            continue;
        };
        match best.get(id).copied() {
            None => {
                best.insert(id.to_owned(), index);
            }
            Some(current) => {
                let (held, holder) = (&items[current].0, &items[current].1);
                let newer = updated(value) > updated(held)
                    || (updated(value) == updated(held)
                        && owner(id).as_deref() == Some(client.as_str())
                        && holder != client);
                if newer {
                    best.insert(id.to_owned(), index);
                }
            }
        }
    }
    (0..items.len())
        .filter(|index| {
            items[*index].0["id"]
                .as_str()
                .is_none_or(|id| best.get(id) == Some(index))
        })
        .collect()
}

/// (limit, ascending, query for each computer) of a merged list.
type ListQuery = (usize, bool, Vec<(String, String)>);

/// The merged list's query: from the request for a first page, from the
/// cursor for later ones.
fn saved_query(query: &[(String, String)], first_page: bool) -> Option<ListQuery> {
    let limit = query_get(query, "limit")
        .and_then(|l| l.parse::<usize>().ok())
        .filter(|l| *l > 0)
        .unwrap_or(100)
        .min(1000);
    if first_page {
        let ascending = query_get(query, "order") == Some("asc");
        let mut base: Vec<(String, String)> = query
            .iter()
            .filter(|(k, _)| k != "cursor" && k != "limit")
            .cloned()
            .collect();
        base.push(("limit".into(), limit.to_string()));
        return Some((limit, ascending, base));
    }
    let cursor = decode_cursor(query_get(query, "cursor")?)?;
    let saved = cursor.c?.get("_q")?.clone();
    let ascending = saved["asc"].as_bool()?;
    let mut base: Vec<(String, String)> = serde_json::from_value(saved["q"].clone()).ok()?;
    base.retain(|(k, _)| k != "limit");
    base.push(("limit".into(), limit.to_string()));
    Some((limit, ascending, base))
}

/* ---------- other merged lists ---------- */

async fn fetch_json(state: &AppState, computer: &Computer, path: &str) -> Option<Value> {
    let response = tunnel::request(state, &computer.id, get(path)).await.ok()?;
    if response.status != StatusCode::OK {
        return None;
    }
    let bytes = axum::body::to_bytes(response.body, MAX_JSON).await.ok()?;
    let mut value: Value = serde_json::from_slice(&bytes).ok()?;
    learn_owners(state, &computer.id, &value);
    rewrite::to_virtual(&computer.rewrite(), &mut value);
    Some(value)
}

/// `{data: {...}}` answers, merged key by key.
async fn merge_data_objects(state: &AppState, online: &[Computer], path: &str) -> Response {
    let values = join_all(online.iter().map(|c| fetch_json(state, c, path))).await;
    let mut data = Map::new();
    for (computer, value) in online.iter().zip(values) {
        if let Some(Value::Object(map)) = value.as_ref().and_then(|v| v.get("data")) {
            for (id, entry) in map {
                // A hidden copy of a session on two computers doesn't count.
                if !state.unified.shadowed(id, &computer.id) {
                    data.insert(id.clone(), entry.clone());
                }
            }
        }
    }
    Json(json!({ "data": data })).into_response()
}

/// Array answers (`/api/project`), concatenated.
async fn merge_arrays(state: &AppState, online: &[Computer], request: &Incoming) -> Response {
    let path = if request.query.is_empty() {
        "/api/project".to_owned()
    } else {
        format!("/api/project?{}", query_string(&request.query))
    };
    let values = join_all(online.iter().map(|c| fetch_json(state, c, &path))).await;
    let mut out = Vec::new();
    for value in values.into_iter().flatten() {
        match value {
            Value::Array(items) => out.extend(items),
            Value::Object(mut map) => {
                if let Some(Value::Array(items)) = map.remove("data") {
                    out.extend(items);
                }
            }
            _ => {}
        }
    }
    Json(Value::Array(out)).into_response()
}

/* ---------- the merged event stream ---------- */

fn events(state: AppState, device: Device, query: Vec<(String, String)>) -> Response {
    let types: Vec<(String, String)> = query.into_iter().filter(|(k, _)| k == "types").collect();
    let (tx, rx) = mpsc::channel::<Bytes>(256);
    let mut revoked = device.revoked.clone();
    tokio::spawn(async move {
        let first = json!({
            "id": format!("evt_{}", uuid::Uuid::new_v4().simple()),
            "type": "server.connected",
            "data": { "stream": uuid::Uuid::new_v4().to_string() },
        });
        if tx
            .send(Bytes::from(format!("data: {first}\n\n")))
            .await
            .is_err()
        {
            return;
        }
        let mut running: std::collections::HashMap<String, tokio::task::JoinHandle<()>> =
            std::collections::HashMap::new();
        let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
        heartbeat.tick().await;
        let mut scan = tokio::time::interval(Duration::from_secs(5));
        // A computer joining or dropping after the start ends the stream: apps
        // reconnect and, on `server.connected`, load sessions and state again,
        // so nothing missed while a computer was away stays stale.
        let (changed_tx, mut changed) = mpsc::channel::<()>(1);
        let mut first_scan = true;
        loop {
            tokio::select! {
                _ = revoked.changed() => break,
                _ = tx.closed() => break,
                _ = changed.recv() => break,
                _ = heartbeat.tick() => {
                    if tx.send(Bytes::from_static(b": heartbeat\n\n")).await.is_err() { break; }
                }
                _ = scan.tick() => {
                    if *revoked.borrow() { break; }
                    let Ok(all) = computers(&state, &device) else { continue };
                    running.retain(|_, task| !task.is_finished());
                    // A computer left this user's access: end the stream, as
                    // for a computer going away.
                    if running.keys().any(|id| !all.iter().any(|(c, _)| &c.id == id)) { break; }
                    for (computer, online) in all {
                        if online && !running.contains_key(&computer.id) {
                            let watch = Watch { late: !first_scan, changed: changed_tx.clone() };
                            let task = tokio::spawn(follow(state.clone(), computer.clone(), types.clone(), tx.clone(), watch));
                            running.insert(computer.id, task);
                        }
                    }
                    first_scan = false;
                }
            }
        }
        for (_, task) in running {
            task.abort();
        }
    });
    // Fused: polling an ended `unfold` again panics.
    let body = Body::from_stream(
        stream::unfold(rx, |mut rx| async move {
            rx.recv()
                .await
                .map(|bytes| (Ok::<_, Infallible>(bytes), rx))
        })
        .fuse(),
    );
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache, no-transform")
        .header("x-accel-buffering", "no")
        .body(body)
        .unwrap_or_else(|_| not_found())
}

/// How a computer's part of the merged stream reports joining or dropping.
struct Watch {
    /// Started after the merged stream did: its joining is news to apps.
    late: bool,
    changed: mpsc::Sender<()>,
}

/// One computer's event stream into the merged one, until it ends.
async fn follow(
    state: AppState,
    computer: Computer,
    types: Vec<(String, String)>,
    tx: mpsc::Sender<Bytes>,
    watch: Watch,
) {
    // Only a computer that was actually streaming counts as dropped, so one
    // whose stream never starts does not end the merged stream over and over.
    if follow_events(&state, &computer, &types, &tx, &watch).await {
        let _ = watch.changed.try_send(());
    }
}

/// Copies one computer's events; true when it was connected and then dropped.
async fn follow_events(
    state: &AppState,
    computer: &Computer,
    types: &[(String, String)],
    tx: &mpsc::Sender<Bytes>,
    watch: &Watch,
) -> bool {
    let path = if types.is_empty() {
        "/api/event".to_owned()
    } else {
        format!("/api/event?{}", query_string(types))
    };
    let request = TunnelRequest {
        method: Method::GET,
        path,
        headers: vec![("accept".into(), "text/event-stream".into())],
        body: None,
    };
    let Ok(response) = tunnel::request(state, &computer.id, request).await else {
        return false;
    };
    if response.status != StatusCode::OK {
        return false;
    }
    let mut buffer: Vec<u8> = Vec::new();
    let mut scanned = 0;
    let mut body = response.body.into_data_stream();
    let mut connected = false;
    while let Some(Ok(chunk)) = body.next().await {
        buffer.extend_from_slice(&chunk);
        while let Some(end) = find_frame_end(&buffer, &mut scanned) {
            let frame: Vec<u8> = buffer.drain(..end + 2).collect();
            let mut joined = false;
            let out = rewrite_frame(&frame[..end], &mut |mut event: Value| {
                if event["type"] == "server.connected" {
                    joined = true;
                    return None;
                }
                let session = event["data"]["sessionID"]
                    .as_str()
                    .or_else(|| {
                        event["data"]["info"]["id"]
                            .as_str()
                            .filter(|id| id.starts_with("ses"))
                    })
                    .or_else(|| event["data"]["form"]["sessionID"].as_str());
                if session.is_some_and(|id| state.unified.shadowed(id, &computer.id)) {
                    return None;
                }
                learn_owners(state, &computer.id, &event["data"]);
                rewrite::to_virtual(&computer.rewrite(), &mut event);
                Some(event)
            });
            if joined && !connected {
                connected = true;
                if watch.late {
                    // Back (or new) after apps loaded their state: end the
                    // merged stream so they load it again, this computer included.
                    let _ = watch.changed.try_send(());
                    return false;
                }
            }
            // Comments (heartbeats) from computers are dropped; we send our own.
            if out.is_empty() || out.starts_with(b":") {
                continue;
            }
            if tx.send(Bytes::from(out)).await.is_err() {
                return false;
            }
        }
        if buffer.len() > MAX_JSON {
            return connected;
        }
    }
    connected
}

#[cfg(test)]
mod tests {
    use super::*;

    fn segments(raw: &str) -> Option<Vec<String>> {
        decode_segments(raw)
    }

    fn device(revoked: bool) -> (Device, watch::Sender<bool>) {
        let (tx, rx) = watch::channel(revoked);
        let device = Device {
            id: "d1".into(),
            name: "app".into(),
            user: None,
            revoked: rx,
        };
        (device, tx)
    }

    #[test]
    fn frames_are_found_across_chunks() {
        let (mut buffer, mut scanned, mut frames) = (Vec::new(), 0, Vec::new());
        for chunk in ["data: a", "b\n", "\ndata: c\n\nda", "ta: d\n\n"] {
            buffer.extend_from_slice(chunk.as_bytes());
            while let Some(end) = find_frame_end(&buffer, &mut scanned) {
                let frame: Vec<u8> = buffer.drain(..end + 2).collect();
                frames.push(String::from_utf8(frame).unwrap());
            }
        }
        assert_eq!(frames, ["data: ab\n\n", "data: c\n\n", "data: d\n\n"]);
        assert!(buffer.is_empty());
    }

    #[test]
    fn a_session_on_two_computers_is_listed_once_newest_copy() {
        let item = |id: &str, updated: f64, client: &str| {
            (
                json!({ "id": id, "time": { "updated": updated } }),
                client.to_owned(),
            )
        };
        let items = vec![
            item("ses_a", 30.0, "new"),
            item("ses_b", 20.0, "one"),
            item("ses_a", 10.0, "old"),
            item("ses_c", 5.0, "one"),
            item("ses_c", 5.0, "two"),
        ];
        let keep = newest_copies(&items, |id| (id == "ses_c").then(|| "two".to_owned()));
        let mut keep: Vec<usize> = keep.into_iter().collect();
        keep.sort();
        assert_eq!(
            keep,
            [0, 1, 4],
            "newest ses_a; tie goes to the routed computer"
        );
    }

    #[test]
    fn a_pinned_duplicate_hides_the_other_copy() {
        let unified = super::super::Unified::default();
        unified.learn("ses_a", "old");
        unified.pin("ses_a", "new");
        assert!(unified.shadowed("ses_a", "old"));
        assert!(!unified.shadowed("ses_a", "new"));
        assert!(!unified.shadowed("ses_b", "old"), "not duplicated");
        unified.learn("ses_a", "old");
        assert_eq!(
            unified.owner("ses_a").as_deref(),
            Some("new"),
            "the hidden copy never takes over"
        );
        unified.forget("ses_a");
        assert!(!unified.shadowed("ses_a", "old"));
    }

    #[test]
    fn socket_routes_and_ticket_routes_share_scopes() {
        let q = |name: &str| vec![("name".to_owned(), name.to_owned())];
        let s = |raw: &str| segments(raw).unwrap();
        assert_eq!(
            socket_scope(&s("/pty/pty_1/connect"), &[]).as_deref(),
            Some("pty:pty_1")
        );
        assert_eq!(
            ticket_scope(&s("/pty/pty_1/connect-token"), &[]).as_deref(),
            Some("pty:pty_1")
        );
        assert_eq!(
            socket_scope(&s("/experimental/persistent-pty/pty_9/connect"), &[]),
            ticket_scope(&s("/experimental/persistent-pty/pty_9/connect-token"), &[]),
        );
        assert_eq!(
            socket_scope(&s("/experimental/client-mcp"), &q("x")).as_deref(),
            Some("mcp:x")
        );
        assert_eq!(
            ticket_scope(&s("/experimental/client-mcp/token"), &q("x")).as_deref(),
            Some("mcp:x")
        );
        // Desktop's live browser: the ticket comes from a plugin RPC.
        assert_eq!(
            socket_scope(&s("/experimental/browser/tunnel"), &[]).as_deref(),
            Some(BROWSER_SCOPE)
        );
        assert_eq!(
            ticket_scope(&s("/rpc/experimental.browser/tunnel.ticket"), &[]).as_deref(),
            Some(BROWSER_SCOPE)
        );
        assert_eq!(
            ticket_scope(&s("/rpc/experimental.browser/attach"), &[]),
            None
        );
        assert!(is_browser_rpc(&s("/rpc/experimental.browser/state")));
        assert!(!is_browser_rpc(&s("/rpc/osbplugin/state")));
        // Anything else is not a socket an app may open here.
        for other in [
            "/event",
            "/pty/pty_1",
            "/pty/x/connect",
            "/experimental/machine/link",
        ] {
            assert_eq!(socket_scope(&s(other), &[]), None, "{other}");
        }
    }

    #[test]
    fn tickets_are_single_use_scoped_and_end_with_the_device() {
        let unified = super::super::Unified::default();
        let (app, _keep) = device(false);
        unified.remember_ticket("t1", "c1", "pty:pty_1".into(), app.clone());
        // Another target: refused, and the ticket stays for its own.
        assert!(unified.take_ticket("t1", "pty:pty_2").is_none());
        let found = unified.take_ticket("t1", "pty:pty_1").expect("ticket");
        assert_eq!(found.client, "c1");
        assert!(
            unified.take_ticket("t1", "pty:pty_1").is_none(),
            "single use"
        );
        assert!(unified.take_ticket("unknown", "pty:pty_1").is_none());

        let (revoked, tx) = device(false);
        unified.remember_ticket("t2", "c1", "mcp:x".into(), revoked);
        tx.send_replace(true);
        assert!(
            unified.take_ticket("t2", "mcp:x").is_none(),
            "revoked device"
        );
        let (dropped, tx) = device(false);
        unified.remember_ticket("t3", "c1", "mcp:x".into(), dropped);
        drop(tx);
        assert!(unified.take_ticket("t3", "mcp:x").is_none(), "device gone");
    }

    #[test]
    fn close_codes_apps_may_receive() {
        assert_eq!(sendable_close(1000), 1000);
        assert_eq!(sendable_close(4404), 4404);
        assert_eq!(sendable_close(1005), 1000);
        assert_eq!(sendable_close(1006), 1000);
        assert_eq!(sendable_close(1015), 1000);
    }

    #[test]
    fn path_segments_are_decoded_and_checked() {
        assert_eq!(segments("/session/ses_1/").unwrap(), ["session", "ses_1"]);
        assert_eq!(segments("/fs/read/a%20b").unwrap(), ["fs", "read", "a b"]);
        assert_eq!(segments("").unwrap(), Vec::<String>::new());
        assert_eq!(segments("/").unwrap(), Vec::<String>::new());
        for bad in [
            "//pair",
            "/a//b",
            "/%2e%2e/pair",
            "/a%2Fb",
            "/a%5Cb",
            "/%00",
            "/%zz",
            "/./x",
        ] {
            assert!(segments(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn blocked_routes_ignore_case() {
        let blocked_path = |raw: &str| blocked(&segments(raw).unwrap());
        for path in [
            "/pair",
            "/PAIR/x",
            "/debug/location",
            "/rpc/osbplugin/status",
            "/rpc/OSBPLUGIN.x",
            "/experimental/machine/file/read",
            "/Experimental/Machine",
        ] {
            assert!(blocked_path(path), "{path}");
        }
        for path in [
            "/session",
            "/rpc/experimental.browser/x",
            "/experimental/session/x",
        ] {
            assert!(!blocked_path(path), "{path}");
        }
    }

    #[test]
    fn single_computer_cursors_round_trip_only_to_their_computer() {
        let mut value = json!({ "data": [], "cursor": { "next": "up-next", "previous": null } });
        wrap_single_cursors(&mut value, "client-a");
        let wrapped = value["cursor"]["next"].as_str().unwrap();
        assert_ne!(wrapped, "up-next");
        assert!(value["cursor"]["previous"].is_null());
        assert_eq!(
            unwrap_single_cursor(wrapped, "client-a").as_deref(),
            Some("up-next")
        );
        assert_eq!(unwrap_single_cursor(wrapped, "client-b"), None);
        assert_eq!(unwrap_single_cursor("not-a-cursor", "client-a"), None);
    }

    #[test]
    fn sse_frames_are_rewritten_and_comments_kept() {
        let mut map = |mut v: Value| {
            v["seen"] = json!(true);
            Some(v)
        };
        assert_eq!(rewrite_frame(b": heartbeat", &mut map), b": heartbeat\n\n");
        let out = rewrite_frame(b"data: {\"type\":\"x\"}", &mut map);
        let text = String::from_utf8(out).unwrap();
        assert!(
            text.starts_with("data: ") && text.ends_with("\n\n") && text.contains("\"seen\":true")
        );
        assert!(rewrite_frame(b"data: not json", &mut map).is_empty());
    }

    #[tokio::test]
    async fn revoking_ends_a_forwarded_event_stream() {
        let (tx, rx) = watch::channel(false);
        let (body_tx, body_rx) = mpsc::channel::<Result<Bytes, Infallible>>(4);
        let response = Response::builder()
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(Body::from_stream(stream::unfold(
                body_rx,
                |mut rx| async move { rx.recv().await.map(|item| (item, rx)) },
            )))
            .unwrap();
        let mut body = end_on_revoke(response, rx).into_body().into_data_stream();
        body_tx
            .send(Ok(Bytes::from_static(b"data: {}\n\n")))
            .await
            .unwrap();
        assert_eq!(body.next().await.unwrap().unwrap(), "data: {}\n\n");
        tx.send_replace(true);
        let end = tokio::time::timeout(Duration::from_secs(5), body.next()).await;
        assert!(matches!(end, Ok(None)), "stream must end on revoke");
        drop(body_tx);
    }
}
