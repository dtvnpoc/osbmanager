//! VS Code in the browser for sandboxes.
//!
//! Each sandbox container runs openvscode-server on its private bridge with
//! the base path `/sandbox/<id>/code`. The manager forwards that path, HTTP
//! and WebSocket, to the container. Access needs a short-lived, HttpOnly
//! cookie that `POST /api/sandboxes/{id}/code` issues to the admin, scoped
//! to that one sandbox's path. The VS Code connection token never leaves the
//! manager except as VS Code's own `vscode-tkn` cookie on that path.
//!
//! VS Code is served from the manager's own origin, so pages a sandbox
//! serves there run with the same origin as the manager UI. The UI says so.

use crate::{
    docker::{CodeTarget, Engine},
    sandbox::{self, validate_id},
    state::AppState,
    ApiError, Result,
};
use axum::{
    body::Body,
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        Path, Request, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};

/// Name of the access cookie. Its path limits it to one sandbox.
const ACCESS_COOKIE: &str = "osb_code";
/// VS Code's connection token cookie (`connectionTokenCookieName`).
const TOKEN_COOKIE: &str = "vscode-tkn";
const ACCESS_SECONDS: i64 = 8 * 60 * 60;
const TARGET_TTL: Duration = Duration::from_secs(30);
const MAX_WS_MESSAGE: usize = 64 * 1024 * 1024;

/// Headers that describe one connection and must not be forwarded.
const HOP_BY_HOP: [&str; 9] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "proxy-connection",
];

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sandboxes/{id}/code", post(open_code))
        .route("/sandbox/{id}/code", any(add_slash))
        .route("/sandbox/{id}/code/", any(proxy))
        .route("/sandbox/{id}/code/{*rest}", any(proxy))
        // openvscode-server sends its ~14 MB workbench uncompressed; over a
        // remote link that is most of the first load. Event streams, images
        // and small answers are left alone (the default predicate).
        .layer(
            tower_http::compression::CompressionLayer::new()
                .gzip(true)
                .br(true),
        )
}

/// The base path VS Code is configured with in a sandbox.
pub fn base_path(id: &str) -> String {
    format!("/sandbox/{id}/code")
}

/* ---------- access cookie ---------- */

/// Signs with a key made at startup; a restart asks the admin to open VS Code again.
fn key() -> &'static [u8; 32] {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut bytes = [0_u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        bytes
    })
}

fn hmac(message: &[u8]) -> [u8; 32] {
    let mut block = [0_u8; 64];
    block[..32].copy_from_slice(key());
    let pad = |byte: u8| block.map(|b| b ^ byte);
    let inner = Sha256::new()
        .chain_update(pad(0x36))
        .chain_update(message)
        .finalize();
    Sha256::new()
        .chain_update(pad(0x5c))
        .chain_update(inner)
        .finalize()
        .into()
}

/// `expires.user.signature`: bound to one sandbox and the user who opened
/// it, so the proxy can check that user still may reach the sandbox.
fn access_value(sandbox: &str, user: &str, expires: i64) -> String {
    let signature = hmac(format!("{sandbox}\n{user}\n{expires}").as_bytes());
    format!("{expires}.{user}.{}", hex::encode(signature))
}

/// The user id of a valid cookie for this sandbox.
fn access_user(value: &str, sandbox: &str, now: i64) -> Option<String> {
    let mut parts = value.splitn(3, '.');
    let (expires, user, signature) = (parts.next()?, parts.next()?, parts.next()?);
    let expires = expires.parse::<i64>().ok()?;
    if expires <= now || expires > now + ACCESS_SECONDS + 60 || user.len() > 64 {
        return None;
    }
    let expected = access_value(sandbox, user, expires);
    let expected = expected
        .rsplit_once('.')
        .map(|(_, s)| s)
        .unwrap_or_default();
    let same = expected.len() == signature.len()
        && expected
            .bytes()
            .zip(signature.bytes())
            .fold(0_u8, |acc, (a, b)| acc | (a ^ b))
            == 0;
    same.then(|| user.to_owned())
}

/// Whether the user still may open this sandbox (enabled, with access).
/// Cached briefly: VS Code makes many requests per second.
fn user_may_open(state: &AppState, user: &str, sandbox: &str) -> bool {
    type Seen = Mutex<HashMap<(String, String), (bool, Instant)>>;
    static SEEN: OnceLock<Seen> = OnceLock::new();
    let seen = SEEN.get_or_init(Default::default);
    let key = (user.to_owned(), sandbox.to_owned());
    if let Some((ok, at)) = seen.lock().ok().and_then(|m| m.get(&key).copied()) {
        if at.elapsed() < Duration::from_secs(15) {
            return ok;
        }
    }
    let ok = state
        .db
        .lock()
        .ok()
        .and_then(|conn| crate::users::access_for_user(&conn, user).ok().flatten())
        .is_some_and(|access| access.sandbox(sandbox));
    if let Ok(mut map) = seen.lock() {
        map.retain(|_, (_, at)| at.elapsed() < Duration::from_secs(60));
        map.insert(key, (ok, Instant::now()));
    }
    ok
}

/// Every `name=value` pair from the request's Cookie headers.
fn cookies(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| {
            let (name, value) = pair.trim().split_once('=')?;
            Some((name.trim().to_owned(), value.trim().to_owned()))
        })
        .collect()
}

fn secure(state: &AppState) -> &'static str {
    if state.config.public_url.starts_with("https://") {
        "; Secure"
    } else {
        ""
    }
}

/* ---------- opening VS Code ---------- */

/// Issues the access cookie for one running sandbox with VS Code.
async fn open_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response> {
    let id = validate_id(&id)?.to_owned();
    let access = state.access(&headers)?;
    access.require_sandbox(&id)?;
    resolve(&state, &id, true).await?;
    let expires = crate::auth::now() + ACCESS_SECONDS;
    let base = base_path(&id);
    let cookie = format!(
        "{ACCESS_COOKIE}={}; Path={base}; Max-Age={ACCESS_SECONDS}; HttpOnly; SameSite=Strict{}",
        access_value(&id, &access.user.id, expires),
        secure(&state)
    );
    let mut response = Json(json!({ "url": format!("{base}/") })).into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|_| ApiError::internal("Invalid cookie"))?,
    );
    Ok(response)
}

async fn add_slash(Path(id): Path<String>) -> Result<Response> {
    let id = validate_id(&id)?;
    Ok((
        StatusCode::TEMPORARY_REDIRECT,
        [(header::LOCATION, format!("{}/", base_path(id)))],
    )
        .into_response())
}

/* ---------- upstream ---------- */

fn targets() -> &'static Mutex<HashMap<String, (CodeTarget, Instant)>> {
    static TARGETS: OnceLock<Mutex<HashMap<String, (CodeTarget, Instant)>>> = OnceLock::new();
    TARGETS.get_or_init(Mutex::default)
}

/// Where the sandbox's VS Code listens. Looked up from the engine, then cached briefly.
async fn resolve(state: &AppState, id: &str, fresh: bool) -> Result<CodeTarget> {
    if !fresh {
        let cached = targets()
            .lock()
            .ok()
            .and_then(|map| map.get(id).cloned())
            .filter(|(_, at)| at.elapsed() < TARGET_TTL);
        if let Some((target, _)) = cached {
            return Ok(target);
        }
    }
    let engine = Engine::connect()
        .await
        .map_err(|_| ApiError::unavailable("Docker is not reachable"))?;
    let target = sandbox::code_target(state, &engine, id).await?;
    if let Ok(mut map) = targets().lock() {
        map.retain(|_, (_, at)| at.elapsed() < TARGET_TTL);
        map.insert(id.to_owned(), (target.clone(), Instant::now()));
    }
    Ok(target)
}

/// Drops the cached address, after the container was replaced or stopped answering.
pub(crate) fn forget(id: &str) {
    if let Ok(mut map) = targets().lock() {
        map.remove(id);
    }
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(5))
            .pool_idle_timeout(Duration::from_secs(60))
            .tcp_nodelay(true)
            .build()
            .expect("HTTP client")
    })
}

/// Request headers for the sandbox: no connection headers, no manager
/// credentials, and VS Code's token in place of the browser's cookies for it.
fn upstream_headers(headers: &HeaderMap, token: &str) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (name, value) in headers {
        let lower = name.as_str();
        if HOP_BY_HOP.contains(&lower)
            || lower == "cookie"
            || lower == "authorization"
            || lower.starts_with("sec-websocket-")
            || lower.starts_with("x-forwarded-")
        {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    let mut jar: Vec<String> = cookies(headers)
        .into_iter()
        .filter(|(name, _)| name != ACCESS_COOKIE && name != TOKEN_COOKIE)
        .map(|(name, value)| format!("{name}={value}"))
        .collect();
    jar.push(format!("{TOKEN_COOKIE}={token}"));
    if let Ok(value) = HeaderValue::from_str(&jar.join("; ")) {
        out.insert(header::COOKIE, value);
    }
    out
}

/// `…/static/node_modules/vsda/…`: the closed-source module VS Code probes for.
fn is_vsda(path: &str) -> bool {
    path.contains("/node_modules/vsda/")
}

fn bad_gateway(message: &str) -> Response {
    ApiError::new(StatusCode::BAD_GATEWAY, message).into_response()
}

/* ---------- proxy ---------- */

async fn proxy(
    State(state): State<AppState>,
    Path(params): Path<HashMap<String, String>>,
    upgrade: std::result::Result<
        WebSocketUpgrade,
        axum::extract::ws::rejection::WebSocketUpgradeRejection,
    >,
    request: Request,
) -> Response {
    let Some(id) = params.get("id").and_then(|id| validate_id(id).ok()) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let id = id.to_owned();
    let headers = request.headers();

    let now = crate::auth::now();
    let allowed = cookies(headers)
        .iter()
        .filter(|(name, _)| name == ACCESS_COOKIE)
        .filter_map(|(_, value)| access_user(value, &id, now))
        .any(|user| user_may_open(&state, &user, &id));
    if !allowed {
        return (
            StatusCode::FORBIDDEN,
            "Open VS Code from the Sandboxes page in OSB Manager.",
        )
            .into_response();
    }
    // Requests that change state must come from this site.
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    let unsafe_method = !matches!(
        *request.method(),
        Method::GET | Method::HEAD | Method::OPTIONS
    );
    if (upgrade.is_ok() || unsafe_method)
        && origin.is_some_and(|o| o != state.config.public_url && o != "null")
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    // VS Code's web client asks for Microsoft's closed `vsda` module on every
    // load; openvscode-server doesn't ship it. Answer at once with an empty,
    // cacheable 404 instead of a round trip to the sandbox that leaves the
    // unread error body holding a connection.
    if is_vsda(request.uri().path()) {
        return (
            StatusCode::NOT_FOUND,
            [
                (header::CACHE_CONTROL, "private, max-age=86400"),
                (header::CONTENT_LENGTH, "0"),
            ],
        )
            .into_response();
    }

    let target = match resolve(&state, &id, false).await {
        Ok(target) => target,
        Err(error) => return error.into_response(),
    };
    let path = request
        .uri()
        .path_and_query()
        .map(|p| p.as_str().to_owned())
        .unwrap_or_else(|| format!("{}/", base_path(&id)));
    let sent_token = cookies(headers)
        .into_iter()
        .any(|(name, value)| name == TOKEN_COOKIE && value == target.token);

    let mut response = match upgrade {
        Ok(upgrade) => websocket(upgrade, &target, &path, headers).await,
        Err(_) => http(request, &target, &path).await,
    };
    if response.status() == StatusCode::BAD_GATEWAY {
        forget(&id);
    }
    // VS Code's web client reads its connection token from this cookie.
    if !sent_token {
        let cookie = format!(
            "{TOKEN_COOKIE}={}; Path={}; Max-Age={ACCESS_SECONDS}; SameSite=Strict{}",
            target.token,
            base_path(&id),
            secure(&state)
        );
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            response.headers_mut().append(header::SET_COOKIE, value);
        }
    }
    response
}

async fn http(request: Request, target: &CodeTarget, path: &str) -> Response {
    let (parts, body) = request.into_parts();
    let url = format!("http://{}{path}", target.address);
    let mut upstream = client()
        .request(parts.method, url)
        .headers(upstream_headers(&parts.headers, &target.token));
    // Only requests that declare a body get one; a streamed empty body
    // would be sent chunked.
    let has_body = parts.headers.contains_key(header::CONTENT_LENGTH)
        || parts.headers.contains_key(header::TRANSFER_ENCODING);
    if has_body {
        upstream = upstream.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }
    let upstream = upstream.send().await;
    let upstream = match upstream {
        Ok(upstream) => upstream,
        Err(error) => {
            eprintln!("VS Code proxy: {error}");
            return bad_gateway(
                "VS Code is not reachable in this sandbox. It may still be starting.",
            );
        }
    };
    let mut response = Response::builder().status(upstream.status());
    for (name, value) in upstream.headers() {
        if HOP_BY_HOP.contains(&name.as_str()) {
            continue;
        }
        // The manager sets VS Code's token cookie itself, on the sandbox's
        // path, so a recreated container's new token replaces the old one.
        if name == header::SET_COOKIE
            && value
                .to_str()
                .is_ok_and(|v| v.trim_start().starts_with(&format!("{TOKEN_COOKIE}=")))
        {
            continue;
        }
        // Everything here is behind the access cookie; shared caches (a CDN
        // in front of the manager) must not keep a copy.
        if name == header::CACHE_CONTROL {
            let private = value
                .to_str()
                .unwrap_or_default()
                .replace("public", "private");
            if let Ok(value) = HeaderValue::from_str(&private) {
                response = response.header(name, value);
            }
            continue;
        }
        response = response.header(name, value);
    }
    // Workspace files served as pages must not run scripts on this origin.
    if path.contains("/vscode-remote-resource") {
        response = response.header(header::CONTENT_SECURITY_POLICY, "sandbox");
    }
    response
        .body(Body::from_stream(upstream.bytes_stream()))
        .unwrap_or_else(|_| bad_gateway("Invalid response from VS Code"))
}

async fn websocket(
    upgrade: WebSocketUpgrade,
    target: &CodeTarget,
    path: &str,
    headers: &HeaderMap,
) -> Response {
    let Ok(mut request) = format!("ws://{}{path}", target.address).into_client_request() else {
        return bad_gateway("Invalid VS Code address");
    };
    for (name, value) in upstream_headers(headers, &target.token) {
        let Some(name) = name else { continue };
        if name == header::HOST {
            continue;
        }
        request.headers_mut().insert(name, value);
    }
    // VS Code compares the Host it sees with the page's origin.
    if let Some(host) = headers.get(header::HOST) {
        request.headers_mut().insert(header::HOST, host.clone());
    }
    let connect = tokio::time::timeout(Duration::from_secs(10), async {
        let stream = tokio::net::TcpStream::connect(&target.address).await?;
        // VS Code's protocol is many small frames; Nagle would hold each one back.
        stream.set_nodelay(true)?;
        let config = tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(Some(MAX_WS_MESSAGE))
            .max_frame_size(Some(MAX_WS_MESSAGE));
        tokio_tungstenite::client_async_with_config(request, stream, Some(config))
            .await
            .map_err(std::io::Error::other)
    })
    .await;
    let upstream = match connect {
        Ok(Ok((upstream, _))) => upstream,
        Ok(Err(error)) => {
            eprintln!("VS Code proxy websocket: {error}");
            return bad_gateway("VS Code is not reachable in this sandbox");
        }
        Err(_) => return bad_gateway("VS Code did not answer in time"),
    };
    upgrade
        .max_message_size(MAX_WS_MESSAGE)
        .max_frame_size(MAX_WS_MESSAGE)
        .on_upgrade(move |socket| relay(socket, upstream))
}

type Upstream = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

/// Copies messages both ways until either side closes.
async fn relay(browser: WebSocket, upstream: Upstream) {
    let (mut to_browser, mut from_browser) = browser.split();
    let (mut to_upstream, mut from_upstream) = upstream.split();
    let up = async {
        while let Some(Ok(message)) = from_browser.next().await {
            let forward = match message {
                Message::Text(text) => tungstenite::Message::Text(text.as_str().into()),
                Message::Binary(bytes) => tungstenite::Message::Binary(bytes),
                Message::Close(frame) => {
                    let frame = frame.map(|f| tungstenite::protocol::CloseFrame {
                        code: f.code.into(),
                        reason: f.reason.as_str().into(),
                    });
                    let _ = to_upstream.send(tungstenite::Message::Close(frame)).await;
                    break;
                }
                Message::Ping(_) | Message::Pong(_) => continue,
            };
            if to_upstream.send(forward).await.is_err() {
                break;
            }
        }
        let _ = to_upstream.close().await;
    };
    let down = async {
        while let Some(Ok(message)) = from_upstream.next().await {
            let forward = match message {
                tungstenite::Message::Text(text) => Message::Text(text.as_str().into()),
                tungstenite::Message::Binary(bytes) => Message::Binary(bytes),
                tungstenite::Message::Close(frame) => {
                    let frame = frame.map(|f| CloseFrame {
                        code: f.code.into(),
                        reason: f.reason.as_str().into(),
                    });
                    let _ = to_browser.send(Message::Close(frame)).await;
                    break;
                }
                _ => continue,
            };
            if to_browser.send(forward).await.is_err() {
                break;
            }
        }
        let _ = to_browser.close().await;
    };
    tokio::select! {
        _ = up => {},
        _ = down => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderName;

    const ID: &str = "2f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10";
    const OTHER: &str = "3f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10";

    #[test]
    fn access_cookie_is_bound_to_one_sandbox_and_expires() {
        let now = 1_000_000;
        let value = access_value(ID, "u1", now + 60);
        assert_eq!(access_user(&value, ID, now).as_deref(), Some("u1"));
        assert!(access_user(&value, OTHER, now).is_none());
        assert!(access_user(&value, ID, now + 61).is_none());
        let (expires, rest) = value.split_once('.').unwrap();
        let forged = format!("{}.{rest}", expires.parse::<i64>().unwrap() + 1);
        assert!(access_user(&forged, ID, now).is_none());
        // Another user's id with this signature is refused.
        let signature = value.rsplit_once('.').unwrap().1;
        assert!(access_user(&format!("{expires}.u2.{signature}"), ID, now).is_none());
        assert!(access_user("garbage", ID, now).is_none());
        // Too far in the future is refused even with a valid signature.
        assert!(access_user(&access_value(ID, "u1", now + 10 * ACCESS_SECONDS), ID, now).is_none());
    }

    #[test]
    fn vsda_probe_is_answered_locally() {
        assert!(is_vsda(&format!(
            "/sandbox/{ID}/code/stable-0725/static/node_modules/vsda/rust/web/vsda_bg.wasm"
        )));
        assert!(!is_vsda(&format!(
            "/sandbox/{ID}/code/stable-0725/static/out/vs/code/browser/workbench/workbench.js"
        )));
    }

    #[test]
    fn upstream_gets_the_vscode_token_but_no_manager_credentials() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            "osb_code=a.b; theme=dark; vscode-tkn=wrong"
                .parse()
                .unwrap(),
        );
        headers.insert(header::AUTHORIZATION, "Bearer secret".parse().unwrap());
        headers.insert(header::CONNECTION, "upgrade".parse().unwrap());
        headers.insert(
            HeaderName::from_static("x-forwarded-for"),
            "1.2.3.4".parse().unwrap(),
        );
        headers.insert(header::ACCEPT, "text/html".parse().unwrap());
        let out = upstream_headers(&headers, "tok");
        assert_eq!(
            out.get(header::COOKIE).unwrap(),
            "theme=dark; vscode-tkn=tok"
        );
        assert!(out.get(header::AUTHORIZATION).is_none());
        assert!(out.get(header::CONNECTION).is_none());
        assert!(out.get("x-forwarded-for").is_none());
        assert_eq!(out.get(header::ACCEPT).unwrap(), "text/html");
    }
}
