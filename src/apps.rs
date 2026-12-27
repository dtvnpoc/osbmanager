//! Devices using the unified OpenCode API: the official OpenCode apps
//! (Desktop, iOS, Android) sign in with a password shown once or a one-time
//! pairing code (docs/unified-api.md, "App credentials").
//!
//! Credentials are `osbapp_` + 32 random bytes, stored as SHA-256. They are
//! never admin sessions or client tokens: those live in other tables and have
//! another shape. Failed sign-ins are counted, and too many in a minute turn
//! the answer from 401 into 429, but a valid credential always passes, so a
//! flood of bad attempts cannot lock real devices out.

use crate::{auth, ApiError, AppState, Result};
use axum::{
    extract::{ConnectInfo, Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use duckdb::{params, OptionalExt};
use rand::{rngs::OsRng, RngCore};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
};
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

const MAX_DEVICES: i64 = 50;
const MAX_PENDING_CODES: usize = 8;
const CODE_SECONDS: i64 = 300;
/// More failed sign-ins than this in a minute, from anywhere, answer 429.
const GLOBAL_FAILURES: usize = 120;
/// More failed sign-ins than this in a minute from one address answer 429.
const ADDRESS_FAILURES: usize = 20;
const MAX_TRACKED_FAILURES: usize = 4096;
const LAST_USED_SECONDS: i64 = 60;
const DEFAULT_PAIRED_NAME: &str = "Paired device";

struct PendingCode {
    hash: String,
    expires: i64,
    name: String,
    /// Who made the code; the paired device belongs to them.
    user: String,
}

#[derive(Default)]
struct Data {
    pending: VecDeque<PendingCode>,
    failures: VecDeque<(i64, Option<IpAddr>)>,
    revocations: HashMap<String, watch::Sender<bool>>,
    last_used: HashMap<String, i64>,
}

/// Pairing codes, failed-attempt counters and revocation signals.
#[derive(Clone, Default)]
pub struct Apps {
    inner: Arc<Mutex<Data>>,
}

impl Apps {
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Data>> {
        self.inner
            .lock()
            .map_err(|_| ApiError::internal("App state unavailable"))
    }
}

/// A device that passed [`authenticate`].
#[derive(Clone)]
pub struct Device {
    pub id: String,
    pub name: String,
    /// The manager user who paired it; it reaches only that user's clients.
    /// `None` for devices from before users existed (they act as admin).
    pub user: Option<String>,
    /// Becomes `true` when the device is revoked. Long-lived responses
    /// (event streams, sockets) must end when it does.
    pub revoked: watch::Receiver<bool>,
}

/// Admin routes under `/api/apps` and the public `GET /auth/connect/{code}`.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/apps", get(list).post(create))
        .route("/api/apps/pair", post(pair))
        .route("/api/apps/{id}", delete(remove))
        .route("/auth/connect/{code}", get(connect))
}

fn random<const N: usize>() -> String {
    let mut bytes = [0; N];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn device_name(input: &str) -> Result<String> {
    let name = input.trim();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err(ApiError::bad_request(
            "Device name must be 1 to 64 characters",
        ));
    }
    Ok(name.to_owned())
}

#[derive(Deserialize)]
struct Create {
    name: String,
}

#[derive(Deserialize)]
struct Pair {
    name: Option<String>,
}

/// Adds a device for `user` and returns its id and credential.
fn insert(state: &AppState, name: &str, kind: &str, user: &str) -> Result<(String, String)> {
    let conn = state.db.lock()?;
    let count: i64 = conn.query_row("SELECT count(*) FROM app_devices", [], |r| r.get(0))?;
    if count >= MAX_DEVICES {
        return Err(ApiError::bad_request(format!(
            "At most {MAX_DEVICES} devices; revoke one first"
        )));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let token = format!("osbapp_{}", random::<32>());
    conn.execute(
        "INSERT INTO app_devices (id, name, kind, token_hash, created_at, user_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, name, kind, auth::token_hash(&token), auth::now(), user],
    )?;
    Ok((id, token))
}

/// Admins see every device (with its owner); members their own.
async fn list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Vec<Value>>> {
    let access = state.access(&headers)?;
    access.require(access.apps())?;
    let conn = state.db.lock()?;
    let mut statement = conn.prepare(
        "SELECT d.id, d.name, d.kind, d.created_at, d.last_used_at, u.email FROM app_devices d
         LEFT JOIN users u ON u.id = d.user_id
         WHERE ?1 OR d.user_id = ?2
         ORDER BY d.created_at DESC, d.id DESC",
    )?;
    let rows = statement
        .query_map(params![access.admin(), access.user.id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "kind": r.get::<_, String>(2)?,
                "created_at": r.get::<_, i64>(3)?,
                "last_used_at": r.get::<_, Option<i64>>(4)?,
                "owner": r.get::<_, Option<String>>(5)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(Json(rows))
}

async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Create>,
) -> Result<Response> {
    let access = state.access(&headers)?;
    access.require(access.apps())?;
    let name = device_name(&body.name)?;
    let (id, password) = insert(&state, &name, "password", &access.user.id)?;
    Ok(no_store(Json(
        json!({ "id": id, "name": name, "kind": "password", "password": password }),
    )))
}

async fn pair(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Pair>,
) -> Result<Response> {
    let access = state.access(&headers)?;
    access.require(access.apps())?;
    let name = match body.name.as_deref().map(str::trim) {
        None | Some("") => DEFAULT_PAIRED_NAME.to_owned(),
        Some(name) => device_name(name)?,
    };
    let code = random::<16>();
    let now = auth::now();
    {
        let mut data = state.apps.lock()?;
        data.pending.retain(|p| p.expires > now);
        while data.pending.len() >= MAX_PENDING_CODES {
            data.pending.pop_front();
        }
        data.pending.push_back(PendingCode {
            hash: auth::token_hash(&code),
            expires: now + CODE_SECONDS,
            name,
            user: access.user.id.clone(),
        });
    }
    let url = state.config.public_url.trim_end_matches('/');
    let qr = json!({ "code": code, "urls": [url] }).to_string();
    Ok(no_store(Json(json!({
        "code": code,
        "expires_in": CODE_SECONDS,
        "link": format!("{url}/auth/connect/{code}"),
        "qr": qr,
    }))))
}

async fn remove(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let access = state.access(&headers)?;
    access.require(access.apps())?;
    // Same lock order as `authenticate`: app state, then the database.
    let mut data = state.apps.lock()?;
    let deleted = state.db.lock()?.execute(
        "DELETE FROM app_devices WHERE id = ?1 AND (?2 OR user_id = ?3)",
        params![id, access.admin(), access.user.id],
    )?;
    if deleted == 0 {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Device not found"));
    }
    if let Some(revoked) = data.revocations.remove(&id) {
        revoked.send_replace(true);
    }
    data.last_used.remove(&id);
    Ok(StatusCode::NO_CONTENT)
}

/// A user was disabled or removed: their devices are revoked at once.
pub fn revoke_user(state: &AppState, user: &str) -> Result<()> {
    let mut data = state.apps.lock()?;
    let conn = state.db.lock()?;
    let ids: Vec<String> = conn
        .prepare("SELECT id FROM app_devices WHERE user_id = ?1")?
        .query_map([user], |r| r.get(0))?
        .collect::<std::result::Result<_, _>>()?;
    conn.execute("DELETE FROM app_devices WHERE user_id = ?1", [user])?;
    drop(conn);
    for id in ids {
        if let Some(revoked) = data.revocations.remove(&id) {
            revoked.send_replace(true);
        }
        data.last_used.remove(&id);
    }
    Ok(())
}

/// The caller's address for failure counting: `CF-Connecting-IP` only when
/// the operator says the manager sits behind Cloudflare.
fn address(headers: &HeaderMap, peer: Option<SocketAddr>) -> Option<IpAddr> {
    if std::env::var("OSB_TRUST_CF_IP").as_deref() == Ok("1") {
        if let Some(ip) = headers
            .get("cf-connecting-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse().ok())
        {
            return Some(ip);
        }
    }
    peer.map(|p| p.ip())
}

/// Records a failed attempt. Returns whether this address, or everyone,
/// failed too often in the last minute.
fn record_failure(data: &mut Data, ip: Option<IpAddr>, now: i64) -> bool {
    while data.failures.front().is_some_and(|(at, _)| *at <= now - 60) {
        data.failures.pop_front();
    }
    if data.failures.len() >= MAX_TRACKED_FAILURES {
        data.failures.pop_front();
    }
    data.failures.push_back((now, ip));
    data.failures.len() > GLOBAL_FAILURES
        || ip.is_some_and(|ip| {
            data.failures
                .iter()
                .filter(|(_, from)| *from == Some(ip))
                .count()
                > ADDRESS_FAILURES
        })
}

fn too_many() -> Response {
    let mut response = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({ "_tag": "TooManyRequests", "message": "Too many failed sign-ins" })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
    response
}

fn no_store(body: impl IntoResponse) -> Response {
    let mut response = body.into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Takes a pairing code: single use, and only before it expires.
fn take_code(data: &mut Data, code: &str, now: i64) -> Option<(String, String)> {
    data.pending.retain(|p| p.expires > now);
    let hash = auth::token_hash(code);
    let index = data.pending.iter().position(|p| p.hash == hash)?;
    data.pending.remove(index).map(|p| (p.name, p.user))
}

const CONNECT_PAGE: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>Pair with OSB Manager</title></head><body style=\"font-family:system-ui,sans-serif;background:#111;color:#eee;padding:2rem\"><p>Open this link in the OpenCode app, or scan the QR code.</p></body></html>";

/// `GET /auth/connect/{code}`, as in OpenCode (`handlers/server.ts`): a
/// browser gets a page and the code stays valid; an app exchanges the code
/// for a credential once.
async fn connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    Path(code): Path<String>,
) -> Response {
    let wants_page = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/html"));
    if wants_page {
        return no_store(Html(CONNECT_PAGE));
    }
    let ip = address(&headers, peer.map(|Extension(ConnectInfo(addr))| addr));
    let now = auth::now();
    let mut data = match state.apps.lock() {
        Ok(data) => data,
        Err(error) => return error.into_response(),
    };
    let Some((name, user)) = (code.len() <= 64)
        .then(|| take_code(&mut data, &code, now))
        .flatten()
    else {
        if record_failure(&mut data, ip, now) {
            return too_many();
        }
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "_tag": "UnauthorizedError", "message": "Pairing link expired or already used" })),
        )
            .into_response();
    };
    drop(data);
    match insert(&state, &name, "paired", &user) {
        Ok((_, token)) => no_store(Json(json!({ "token": token }))),
        Err(error) => error.into_response(),
    }
}

/// The `opencode:<password>` credential of a request: the `auth_token` query
/// parameter (base64) wins over `Authorization: Basic`, as in OpenCode
/// (`server/src/middleware/authorization.ts:56-62`).
fn credential(headers: &HeaderMap, query: Option<&str>) -> Option<String> {
    let from_query = query.and_then(|q| {
        url::form_urlencoded::parse(q.as_bytes())
            .find(|(key, _)| key == "auth_token")
            .map(|(_, value)| value.into_owned())
            .filter(|value| !value.is_empty())
    });
    let encoded = from_query.or_else(|| {
        let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
        let (scheme, rest) = value.split_once(char::is_whitespace)?;
        scheme
            .eq_ignore_ascii_case("basic")
            .then(|| rest.trim().to_owned())
    })?;
    let decoded = String::from_utf8(STANDARD.decode(encoded).ok()?).ok()?;
    let (user, password) = decoded.split_once(':')?;
    (user == "opencode" && password.starts_with("osbapp_")).then(|| password.to_owned())
}

/// Authenticates a unified-API request with Basic `opencode:<token>` or the
/// `auth_token` query parameter (base64 of `opencode:<token>`), as OpenCode
/// does. `query` is the raw query string; `peer` the TCP peer when known.
/// On failure returns the response to send as is: OpenCode's 401 body, with
/// `www-authenticate` only when `Sec-Fetch-Mode` is absent or `navigate`, or
/// 429 when this address (or everyone) failed too often.
#[allow(clippy::result_large_err)]
pub fn authenticate(
    state: &AppState,
    headers: &HeaderMap,
    query: Option<&str>,
    peer: Option<SocketAddr>,
) -> std::result::Result<Device, Response> {
    let presented = headers.contains_key(header::AUTHORIZATION)
        || query.is_some_and(|q| q.contains("auth_token="));
    let password = credential(headers, query);
    let mut data = state.apps.lock().map_err(IntoResponse::into_response)?;
    let found = match &password {
        Some(password) => state
            .db
            .lock()
            .map_err(IntoResponse::into_response)?
            .query_row(
                "SELECT id, name, user_id FROM app_devices WHERE token_hash = ?1",
                [auth::token_hash(password)],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| ApiError::from(e).into_response())?,
        None => None,
    };
    let Some((id, name, user)) = found else {
        // Requests without any credential are not attempts: browsers and
        // probes send those to learn that the server wants a password.
        if presented && record_failure(&mut data, address(headers, peer), auth::now()) {
            return Err(too_many());
        }
        return Err(unauthorized(headers));
    };
    let now = auth::now();
    if data
        .last_used
        .get(&id)
        .is_none_or(|last| *last <= now - LAST_USED_SECONDS)
    {
        // Best effort: a failed timestamp write must not refuse the device.
        if let Ok(conn) = state.db.lock() {
            let _ = conn.execute(
                "UPDATE app_devices SET last_used_at = ?1 WHERE id = ?2",
                params![now, id],
            );
        }
        data.last_used.insert(id.clone(), now);
    }
    let revoked = data
        .revocations
        .entry(id.clone())
        .or_insert_with(|| watch::channel(false).0)
        .subscribe();
    Ok(Device {
        id,
        name,
        user,
        revoked,
    })
}

/// OpenCode's cross-site check (`server/src/request-site.ts`, `cors.ts`): a
/// browser request from another site that navigates, or carries an Origin
/// OpenCode's CORS list does not allow, gets 403. Native apps send no
/// `Sec-Fetch-*` headers and pass. Call it only for `/api/*` paths, and not
/// for `/api/experimental/artifacts/{id}/view/*`, which OpenCode exempts.
pub fn reject_cross_site(_state: &AppState, headers: &HeaderMap) -> Option<Response> {
    cross_site(headers).then(|| {
        (
            StatusCode::FORBIDDEN,
            Json(json!({ "_tag": "ForbiddenError", "message": "Cross-site requests to the API are not allowed" })),
        )
            .into_response()
    })
}

/// `rejected` from OpenCode's `request-site.ts`, for a path already known to
/// be under `/api/`.
fn cross_site(headers: &HeaderMap) -> bool {
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    matches!(get("sec-fetch-site"), Some("cross-site" | "same-site"))
        && (get("sec-fetch-mode") == Some("navigate")
            || get("origin").is_some_and(|origin| !allowed_request_origin(origin, get("host"))))
}

/// `isAllowedRequestOrigin` from OpenCode's `cors.ts` (no extra CORS list).
fn allowed_request_origin(origin: &str, host: Option<&str>) -> bool {
    if origin.is_empty() {
        return true;
    }
    let same_host = host.is_some_and(|host| {
        url::Url::parse(origin).is_ok_and(|url| {
            let name = url.host_str().unwrap_or_default();
            match url.port() {
                Some(port) => format!("{name}:{port}") == host,
                None => name == host,
            }
        })
    });
    same_host
        || origin.starts_with("http://localhost:")
        || origin.starts_with("http://127.0.0.1:")
        || origin.starts_with("oc://renderer")
        || matches!(
            origin,
            "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
        )
        || origin.strip_prefix("https://").is_some_and(|rest| {
            rest.strip_suffix("opencode.ai").is_some_and(|prefix| {
                prefix.is_empty()
                    || prefix.strip_suffix('.').is_some_and(|labels| {
                        labels.split('.').all(|label| {
                            !label.is_empty()
                                && label.bytes().all(|b| {
                                    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'
                                })
                        })
                    })
            })
        })
}

/// OpenCode's 401 (`server/src/middleware/authorization.ts:64-79`).
pub fn unauthorized(headers: &HeaderMap) -> Response {
    let mode = headers.get("sec-fetch-mode").and_then(|v| v.to_str().ok());
    let mut response = (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "_tag": "UnauthorizedError", "message": "Authentication required" })),
    )
        .into_response();
    if mode.is_none_or(|m| m == "navigate") {
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static("Basic realm=\"Secure Area\""),
        );
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_single_use_and_expire() {
        let mut data = Data::default();
        for (code, expires) in [("a", 100), ("b", 400)] {
            data.pending.push_back(PendingCode {
                hash: auth::token_hash(code),
                expires,
                name: code.into(),
                user: "u1".into(),
            });
        }
        assert_eq!(
            take_code(&mut data, "a", 50),
            Some(("a".into(), "u1".into())),
            "the device goes to whoever made the code"
        );
        assert_eq!(take_code(&mut data, "a", 50), None, "used");
        assert_eq!(take_code(&mut data, "b", 400), None, "expired");
        assert!(data.pending.is_empty());
    }

    #[test]
    fn failures_limit_per_address_and_globally() {
        let mut data = Data::default();
        let one: IpAddr = "10.0.0.1".parse().unwrap();
        let two: IpAddr = "10.0.0.2".parse().unwrap();
        for _ in 0..ADDRESS_FAILURES {
            assert!(!record_failure(&mut data, Some(one), 1000));
        }
        assert!(record_failure(&mut data, Some(one), 1000));
        assert!(!record_failure(&mut data, Some(two), 1000));
        // A minute later the address starts over.
        assert!(!record_failure(&mut data, Some(one), 1061));

        let mut data = Data::default();
        for _ in 0..GLOBAL_FAILURES {
            assert!(!record_failure(&mut data, None, 1000));
        }
        assert!(record_failure(&mut data, None, 1000));
    }

    #[test]
    fn credentials_need_the_opencode_user_and_an_app_token() {
        let basic = |s: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(
                header::AUTHORIZATION,
                format!("Basic {}", STANDARD.encode(s)).parse().unwrap(),
            );
            headers
        };
        assert_eq!(
            credential(&basic("opencode:osbapp_x"), None).as_deref(),
            Some("osbapp_x")
        );
        assert_eq!(credential(&basic("admin:osbapp_x"), None), None);
        assert_eq!(
            credential(&basic(&format!("opencode:{}", "a".repeat(64))), None),
            None
        );
        let mut bearer = HeaderMap::new();
        bearer.insert(header::AUTHORIZATION, "Bearer osbapp_x".parse().unwrap());
        assert_eq!(credential(&bearer, None), None);
        // The query wins over the header, as in OpenCode.
        let query = format!("x=1&auth_token={}", STANDARD.encode("opencode:osbapp_q"));
        let query: String = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(url::form_urlencoded::parse(query.as_bytes()))
            .finish();
        assert_eq!(
            credential(&basic("opencode:osbapp_h"), Some(&query)).as_deref(),
            Some("osbapp_q")
        );
    }

    #[test]
    fn cross_site_matches_opencode() {
        let rejected = |pairs: &[(&'static str, &'static str)]| {
            let mut headers = HeaderMap::new();
            for (name, value) in pairs {
                headers.insert(*name, HeaderValue::from_static(value));
            }
            cross_site(&headers)
        };
        let host = ("host", "osb.example.com");
        assert!(!rejected(&[]));
        assert!(!rejected(&[
            ("sec-fetch-site", "same-origin"),
            ("sec-fetch-mode", "navigate")
        ]));
        assert!(rejected(&[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "navigate")
        ]));
        assert!(!rejected(&[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "cors"),
            ("origin", "http://localhost:3000")
        ]));
        assert!(!rejected(&[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "cors"),
            ("origin", "https://app.opencode.ai")
        ]));
        assert!(!rejected(&[
            ("sec-fetch-site", "same-site"),
            ("sec-fetch-mode", "cors"),
            ("origin", "https://osb.example.com"),
            host
        ]));
        assert!(rejected(&[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "cors"),
            ("origin", "https://evil.example"),
            host
        ]));
        assert!(rejected(&[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "cors"),
            ("origin", "https://evilopencode.ai")
        ]));
        assert!(rejected(&[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "cors"),
            ("origin", "null")
        ]));
        assert!(!rejected(&[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "no-cors")
        ]));
    }
}
